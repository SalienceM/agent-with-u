"""将固定事实按同一版 Feature 定义投影。只读验证，--record 才更新金标。"""
from pathlib import Path
import sys,json
from trace_features import digest, reach
OUT=Path(__file__).resolve().parent.parent/'examples'

def load(name):
    return json.loads((OUT/(name+'.json')).read_text(encoding='utf-8'))

def hits(graph,key,rules,downstream=True):
    result={}
    for symbol in sorted(reach(graph,key) if downstream else [key]):
        node=graph['nodes'][symbol]
        values=node['facts']
        depth=max([int(x['value']) for x in values if x['kind']=='LOOP'] or [0])
        for d in rules:
            for x in values:
                if x['kind']!=d['kind']:continue
                if x['kind']=='LOOP' and not (int(x['value'])==depth and d['min']<=depth<=d['max']):continue
                if x['kind']=='CALL' and x['value']!=d['target']:continue
                result.setdefault(d['id'],[]).append([symbol,x['value'],x['line']])
    return result

def classify(a,b):
    def subject(occ):
        return sorted((e[0],e[1]) for e in occ)
    return ('ADDED' if not a else 'REMOVED' if not b else
            'CHANGED' if subject(a)!=subject(b) else 'KEPT')

def one(g,rules):
    a,b=g['base'],g['head']
    keys={k for v in g.values() for k,n in v['nodes'].items()
          if any(t['kind'] in ('Scheduled','GetMapping') for t in n['facts'])}
    assert keys<=a['nodes'].keys() and keys<=b['nodes'].keys()
    out={}
    for k in sorted(keys):
        u,v=hits(a,k,rules),hits(b,k,rules)
        diff={}
        for feature in sorted(u.keys()|v.keys()):
            before,after=u.get(feature,[]),v.get(feature,[])
            diff[feature]={'state':classify(before,after),'before':before,'after':after}
        out[k]=diff
    return out

def run(all_data):
    rules=all_data['catalog']['definitions']
    assert len({z['id'] for z in rules})==len(rules)
    snapshots=all_data['features']
    def calls(g):
        return sorted((k,x['value']) for k,n in g['nodes'].items() for x in n['facts'] if x['kind']=='CALL')
    assert calls(snapshots['batch']['head'])==calls(snapshots['batch']['base'])
    groups={k:one(v,rules) for k,v in snapshots.items()}
    q=groups['flight']['FlightApi.get']
    assert q['read']['state']=='CHANGED' and q['write']['state']=='ADDED'
    assert q['write']['after']==[['CacheDao.put','flight_cache',9]]
    assert q['refill']['after']==[['CacheAside.load','CacheDao.put',11]]
    assert hits(snapshots['flight']['head'],'FlightService.find',rules,False)=={}
    assert groups['flight']['ExportApi.csv']['write']['state']=='ADDED'
    assert groups['flight']['SyncJob.run']['write']['state']=='KEPT'
    batch=groups['batch']
    for feature,status in [('lock','REMOVED'),('parallel','ADDED'),('loop13','REMOVED'),('loop5','ADDED')]:
        assert sum(z.get(feature,{}).get('state')==status for z in batch.values())==32
    assert sum(z.get('loop4',{}).get('state')=='KEPT' for z in batch.values())==16
    assert all(z['read']['state']==z['write']['state']=='KEPT' for z in batch.values())
    assert classify([['Foo.run','2',10]],[['Foo.run','2',22]])=='KEPT'
    assert classify([['Foo.run','2',10]],[['Foo.run','3',10]])=='CHANGED'
    return {'schema':'demo.feature-delta/1','catalogDigest':digest(all_data['catalog']),
            'factsDigest':digest(snapshots),'entries':groups}

if __name__=='__main__':
    facts={n:load(n) for n in ('catalog','features')}
    res=run(facts)
    if '--record' in sys.argv:
        (OUT/'feature-delta.json').write_text(json.dumps(res,ensure_ascii=False,sort_keys=True,separators=(',',':'))+'\n',encoding='utf-8')
    assert res==load('feature-delta')
    print('PASS | 131 entry projections, direct vs reachable, symbol/value deltas and line-shift control')
