"""MCP form elicitation 到已有用户问答通道。未回答绝不等同授权。"""
from __future__ import annotations

from typing import Any

from .user_interactions import UserInteractionRequest, normalize_questions


def form_questions(params: dict) -> list[dict]:
    if params.get('mode', 'form') != 'form':
        raise ValueError('Computer Use 只支持表单授权，不自动打开授权 URL')
    schema = params.get('requestedSchema')
    if not isinstance(schema, dict) or schema.get('type') != 'object':
        raise ValueError('MCP 授权表单格式无效')
    properties = schema.get('properties')
    if not isinstance(properties, dict) or not 1 <= len(properties) <= 10:
        raise ValueError('MCP 授权表单字段数量无效')
    questions = []
    for name, field in properties.items():
        # CUA 的授权是有名枚举。不能将未知复杂 schema 降级为自动同意。
        if not isinstance(field, dict) or field.get('type') != 'string':
            raise ValueError('MCP 授权仅支持字符串枚举')
        values = field.get('enum')
        if not isinstance(values, list) or not values or not all(isinstance(v, str) and v for v in values):
            raise ValueError('MCP 授权缺少明确选项')
        names = field.get('enumNames', values)
        if not isinstance(names, list) or len(names) != len(values):
            raise ValueError('MCP 授权选项标签不匹配')
        questions.append({'id': name, 'question': field.get('description') or field.get('title') or name,
                          'options': [{'id': v, 'label': label} for v, label in zip(values, names)],
                          'required': True, 'allowOther': False})
    return normalize_questions(questions)


async def request_consent(params: dict, *, callback: Any, session_id: str, message_id: str,
                          request_id: str, cancelled: Any) -> tuple[dict, UserInteractionRequest | None]:
    if callback is None or cancelled():
        return {'action': 'cancel'}, None
    request = UserInteractionRequest(session_id, message_id, request_id,
        questions=form_questions(params), title='Computer Use 应用授权',
        detail=str(params.get('message') or '')[:16000], cancelled=cancelled)
    # 不提供 skip_response；即使普通工具跳过确认，也必须由用户选应用授权选项。
    decision = await callback(request)
    if decision.get('kind') != 'answers' or cancelled():
        return {'action': 'cancel'}, request
    content = {}
    for question in request.questions:
        answers = decision.get('answers', {}).get(question['id'])
        if not isinstance(answers, list) or len(answers) != 1 or answers[0] not in {o['id'] for o in question['options']}:
            raise ValueError('MCP 授权答案与原选项不一致')
        content[question['id']] = answers[0]
    return {'action': 'accept', 'content': content}, request
