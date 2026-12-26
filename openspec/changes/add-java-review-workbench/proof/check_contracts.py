"""校验 JSON Schema、内容摘要及证据引用。需要 Python jsonschema 4.x。"""
import copy
import json
from jsonschema import Draft202012Validator
from verify import OUT, digest, delta, gate, validate, reach

schema = json.loads((OUT.parent/'contracts'/'artifact.schema.json').read_text(encoding='utf-8'))
Draft202012Validator.check_schema(schema)
check = Draft202012Validator(schema)
all_data = {p.stem:json.loads(p.read_text(encoding='utf-8')) for p in OUT.glob('*.json')}
from project_features import run
bundle = {name:all_data.pop(name) for name in ['features','catalog','feature-delta']}
extra=json.loads((OUT.parent/'contracts'/'feature-bundle.schema.json').read_text(encoding='utf-8'))
Draft202012Validator.check_schema(extra)
Draft202012Validator(extra).validate(bundle)
for project, pair in bundle['features'].items():
    for side, g in pair.items():
        if project=='flight':assert g['hash']==all_data[side]['source'][:7]
        for key,n in g['nodes'].items():
            assert 1 <= n['start'] <= n['end'] <= len(g['files'][n['file']])
            for fact in n['facts']:
                assert n['start']<=fact['line']<=fact['end']<=n['end']
                if fact['kind']=='CALL':assert fact['value'] in g['nodes']
assert run(bundle)==bundle['feature-delta']
print('PASS | feature bundle schema, evidence ranges, call references, deltas')

for k,d in sorted(all_data.items()):
    check.validate(d)
    print('schema PASS',k)
base,head,diff,finding,overlay,review,assistant = [all_data[x] for x in ['base','head','delta','finding','overlay','review','assistant']]
validate(base,head,diff,finding)
assert delta(base,head)==diff
assert gate(diff,overlay['constraints'][0]['entry'])==finding
assert {v['symbol'] for v in overlay['entries']}==set(base['entries'])
assert review['base']==base['factId']==overlay['sourceFactId']
assert review['head']==head['factId'] and review['baseline']==overlay['revision']
for k in ['overlay','delta','finding']:
    assert digest(all_data[k])==review[k+'Digest']
assert review['ruleResults']['R01']==finding['result']
assert review['tests']=='NO_REPORT' and review['ruleResults']['R03']=='UNKNOWN'
assert not any(e['from'] in head['entries'] and 'Dao#' in e['to'] for e in head['calls'].values())
assert review['ruleResults']['R02']=='PASS'
def refs(response):
    if response['reviewId']!=review['id']:raise ValueError('wrong review')
    for claim in response['claims']:
        for ref in claim['refs']:
            value=all_data
            if ref.split('/')[0] not in ['head','base','review']:raise ValueError('not allowed')
            for part in ref.split('/'):value=value[part]
            if value is None:raise ValueError('invalid ref')
refs(assistant)
bad=copy.deepcopy(assistant)
bad['claims'][0]['refs']=['head/calls/missing']
try:refs(bad)
except (ValueError,KeyError):pass
else:raise AssertionError('invalid citation accepted')
bad['claims'][0]['refs']=[]
assert not check.is_valid(bad)
print('PASS | snapshot links, rules, valid refs, nonexistent and missing ref rejection')
