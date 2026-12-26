"""把验证过的固定样例导出为可离线阅读的走查报告。Python 标准库，无 JavaScript。"""
from pathlib import Path
import json
from html import escape as h
from hashlib import sha256

P=Path(__file__).resolve().parent
E=P.parent/'examples'
def read(name):
    return json.loads((E/(name+'.json')).read_text(encoding='utf-8'))
a,b,d,r,p,overlay=map(read,['base','head','delta','review','finding','overlay'])
if (a['factId'],b['factId'])!=(d['base'],d['head']):raise ValueError('wrong fact snapshot')
labels={k['symbol']:k['label'] for k in overlay['entries']}
def short(key):return h(key.split('(')[0].replace('demo.','').replace('#','.'))
def evidence(obj,side):
    ev=obj['evidence']
    f=ev['file']
    text=(P/'fixtures'/side/f).read_text(encoding='utf-8')
    if sha256(text.encode()).hexdigest()!=ev['blob']:raise ValueError('source changed')
    i=ev['start']
    lines=text.splitlines()
    context=''.join('<span'+(' class="hot"' if j==i else '')+'>'+str(j).rjust(3)+'   '+h(lines[j-1])+'</span>' for j in range(max(1,i-2),min(len(lines),i+2)+1))
    return f'<details><summary>{h(f)} · L{i}</summary><pre>{context}</pre></details>'
def render_paths(g,side,paths):
    s=''
    for path in paths:
        links=[g['calls'][z] for z in path['calls']]
        names=[short(z['from']) for z in links]+[short(path['sink'])]
        write=path['mode']=='W'
        mark='<b class="w">写入</b>' if write else '<b class="r">读取</b>'
        s+='<div class="path">'+mark+' <strong>'+h(path['resource'])+'</strong><p class="code">'+' → '.join(names)+'</p>'
        s+=''.join(evidence(z,side) for z in links)+evidence(g['effects'][path['sink']],side)+'</div>'
    return s
article=[]
for entry,changes in sorted(d['impacts'].items(),key=lambda z:z[0]!=p['entry']):
    feature=h(labels[entry])
    reason='<b class="w">R01 阻断</b>' if entry==p['entry'] else '<b>间接受影响</b>'
    article.append('<section><h2>'+feature+'　'+reason+'</h2><div class="grid">')
    for side,g,title in [('base',a,'变更前'),('head',b,'变更后')]:
        paths=changes['before' if side=='base' else 'after']
        article.append('<div><h3>'+title+'　'+g['source'][:7]+'</h3>'+render_paths(g,side,paths)+'</div>')
    article.append('</div></section>')
other='、'.join(h(labels[i]) for i in sorted(set(a['entries'])-set(d['impacts'])))
html="""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PR #128 · 走查证据</title>
<style>
*{box-sizing:border-box}body{margin:0;color:#18243c;background:#f6f7fb;font:16px/1.65 system-ui,sans-serif}
main{max-width:1160px;margin:auto;padding:32px 22px}header,section{background:#fff;padding:23px 26px;border:1px solid #dbe1eb;border-radius:12px;margin-bottom:18px}
h1{font-size:25px;margin:5px 0 13px}h2{font-size:19px;margin:0 0 16px}h3{font-size:15px;margin:0 0 12px;color:#53637b}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.grid>div{min-width:0}
.path{padding:15px;background:#f8faff;border-radius:8px;border:1px solid #e1e6ef;margin-bottom:12px}
b{font-size:13px;display:inline-block;padding:2px 7px;border-radius:4px;background:#eeedff;color:#5046d4}
b.w{background:#ffebed;color:#aa2439}b.r{background:#dbf5ea;color:#08785b}
summary{cursor:pointer;font-size:14px;color:#453ec6;padding:4px 0;overflow-wrap:anywhere}
.code,pre{font:13px/1.65 Consolas,monospace;overflow-wrap:anywhere}pre{overflow:auto;background:white;padding:6px 0}pre span{display:block;width:max-content;min-width:100%}
.hot{color:#352ba8;background:#eeedff}small{color:#586982}p{margin:9px 0}a{color:#4238bc}
@media(max-width:720px){main{padding:10px}header,section{padding:16px}.grid{display:block}h1{font-size:21px}}
</style></head><body><main><header><small>AWU　/　静态走查样例　/　不调用模型</small><h1>PR #128　为航班查询增加缓存</h1>"""
html+=f"""<b>基线 v{h(r['baseline'])}</b>　<b>{len(d['impacts'])} 个入口受影响</b>　<b>调用 +{len(d['added'])} / −{len(d['removed'])}</b>　<b class="w">R01 查询新增写入</b>
<p>原来已有 CacheDao.put。本次修改让查询和导出可以到达它。只有查询受 R01 约束。缓存未命中且返回非空时才会尝试回填。未变入口为{other}。</p>
<small>展开文件名可核对各调用点与 SQL 声明。以下是静态可达关系，未验证真实执行及测试覆盖。每个资源效果展示一条代表性路径。</small></header>"""
html+=''.join(article)+'<footer><small>源树 '+a['source'][:7]+' → '+b['source'][:7]+'　·　仅分析随包 demo 的显式静态调用和本地注解。</small></footer></main></body></html>'
(E/'review-128.html').write_text(html,encoding='utf-8')
print('report PASS |',html.count('<details>'),'expandable code locations')
