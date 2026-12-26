"""从样例重建事实与差异，默认只比对，不覆盖金标。Python 3.10+ 和 JDK 17/21。"""
from pathlib import Path
from hashlib import sha256
from collections import deque
import json, subprocess, sys, re, copy
P = Path(__file__).resolve().parent
OUT = P.parent / 'examples'
def sha(b): return sha256(b).hexdigest()
def digest(d):
    return sha(json.dumps(d,ensure_ascii=False,sort_keys=True,separators=(',',':')).encode())
def build(side):
    root=P/'fixtures'/side
    blobs={f.relative_to(root).as_posix():sha(f.read_bytes().replace(b'\r\n',b'\n')) for f in sorted(root.glob('demo/*.java'))}
    rows=subprocess.check_output(['java','-Dfile.encoding=UTF-8',str(P/'Probe.java'),str(root)],encoding='utf-8',cwd=P)
    nodes,edges,entries,effects={},{},{},{}
    for line in rows.splitlines():
        kind,key,v,path,a,b=line.split('\t')
        ev={'file':path,'blob':blobs[path],'start':int(a),'end':int(b)}
        if kind=='METHOD':
            nodes[key]={'symbol':key,'evidence':ev}
        elif kind=='CALL':
            n=sum(1 for e in edges.values() if (e['from'],e['to'])==(key,v))
            i='C-'+digest([key,v,n])[:12]
            edges[i]={'id':i,'from':key,'to':v,'evidence':ev}
        elif kind in ('GetMapping','Scheduled'):
            entries[key]={'symbol':key,'trigger':'GET' if kind=='GetMapping' else 'CRON','pattern':v,'evidence':ev}
        elif kind=='Sql':
            r=re.fullmatch(r'(SELECT id FROM|REPLACE INTO) (\w+) .*',v)
            if not r: raise ValueError('SQL is outside fixture scope')
            effects[key]={'symbol':key,'resource':r[2],'mode':'R' if r[1].startswith('SELECT') else 'W','evidence':ev}
    f={'schema':'fact/1','scope':'demo-static-methods-only','extractor':'probe/1','source':digest(blobs),
       'blobs':blobs,'nodes':nodes,'calls':edges,'entries':entries,'effects':effects}
    return {**f,'factId':digest(f)}
def reach(g,s):
    paths={s:[]}
    q=deque([s])
    while q:
        u=q.popleft()
        for eid,e in sorted(g['calls'].items()):
            if e['from']==u and e['to'] not in paths:
                paths[e['to']]=paths[u]+[eid]
                q.append(e['to'])
    return paths
def delta(a,b):
    if (a['scope'],a['extractor'])!=(b['scope'],b['extractor']):raise ValueError('incomparable')
    pa,pb=set(a['calls']),set(b['calls'])
    affected={}
    for entry in sorted(a['entries'].keys() | b['entries'].keys()):
        def witnesses(f):
            r=reach(f,entry) if entry in f['entries'] else {}
            return [{'sink':n,'mode':f['effects'][n]['mode'],'resource':f['effects'][n]['resource'],'calls':r[n]} for n in sorted(r.keys() & f['effects'].keys())]
        before,after=witnesses(a),witnesses(b)
        if before!=after: affected[entry]={'before':before,'after':after}
    return {'schema':'delta/1','base':a['factId'],'head':b['factId'],'added':sorted(pb-pa),'removed':sorted(pa-pb),'impacts':affected}
def gate(d,target):
    imp=d['impacts'][target]
    existing={p['resource'] for p in imp['before'] if p['mode']=='W'}
    hits=[p for p in imp['after'] if p['mode']=='W' and p['resource'] not in existing]
    return {'rule':'R01@1','entry':target,'match':'NEW_DB_WRITE_RESOURCE','result':'BLOCK' if hits else 'CLEAR_IN_FIXTURE','witnesses':hits}
def validate(a,b,d,g):
    for f in [a,b]:
        assert f['factId']==digest({k:v for k,v in f.items() if k!='factId'})
        for e in f['calls'].values():assert e['from'] in f['nodes'] and e['to'] in f['nodes']
        for bag in ['nodes','calls','effects','entries']:
            for x in f[bag].values():
                ev=x['evidence']
                assert f['blobs'][ev['file']]==ev['blob'] and 1<=ev['start']<=ev['end']
    assert len(d['added'])==4 and len(d['removed'])==1
    assert {e.split('#')[0] for e in d['impacts']}=={'demo.FlightApi','demo.ExportApi'}
    assert g['result']=='BLOCK' and [p['resource'] for p in g['witnesses']]==['flight_cache']
    assert delta(a,a)['impacts']=={} and delta(b,b)['added']==[]
    assert len(delta(b,a)['removed'])==4
    for key,change in d['impacts'].items():
        for side,f in [('before',a),('after',b)]:
            for path in change[side]:
                n=key
                for i in path['calls']:
                    edge=f['calls'][i]
                    assert edge['from']==n
                    n=edge['to']
                assert n==path['sink'] and f['effects'][n]['resource']==path['resource']
    bad=copy.deepcopy(b)
    bad['extractor']='probe/2'
    try: delta(a,bad)
    except ValueError: pass
    else: raise AssertionError('drift must not pass')
    print('PASS | 3 entries, 2 affected, +4 / -1 calls, R01 BLOCK, evidence chains, identity, inverse, drift')
def main():
    a,b=build('base'),build('head')
    d=delta(a,b)
    g=gate(d,'demo.FlightApi#get(java.lang.String)')
    validate(a,b,d,g)
    for name,item in [('base',a),('head',b),('delta',d),('finding',g)]:
        path=OUT/(name+'.json')
        if '--record' in sys.argv:
            OUT.mkdir(exist_ok=True)
            path.write_text(json.dumps(item,ensure_ascii=False,sort_keys=True,indent=2)+'\n',encoding='utf-8')
        else:
            if item!=json.loads(path.read_text(encoding='utf-8')):raise SystemExit('mismatch '+name)
        print(name,digest(item)[:12],item.get('source','')[:7])
if __name__=='__main__':main()

