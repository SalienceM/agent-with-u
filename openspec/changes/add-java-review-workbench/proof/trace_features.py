"""可复现的 v2 双版本架构样例，构造 8 个模块与 128 个入口，抽取静态证据。"""
import hashlib,json,subprocess,sys,tempfile
from pathlib import Path
P=Path(__file__).resolve().parent
OUT=P.parent/'examples'/'features.json'
mods=['Pnr','Inv','Sch','Fare','Seat','Gate','Leg','Rule']
def make_batch(folder,head):
    root=folder/'demo'
    root.mkdir(parents=True)
    (root/'BatchDao.java').write_text('''package demo;
import java.util.List;
@interface Scheduled { String value(); }
@interface Sql { String value(); }
final class BatchDao {
    @Sql("SELECT id FROM job_queue WHERE state = 'READY'")
    static List<Integer> read() {
        throw new UnsupportedOperationException();
    }
    @Sql("REPLACE INTO audit_log (id) VALUES (?)")
    static void save(int key) {
        throw new UnsupportedOperationException();
    }
}
''',encoding='utf-8')
    for j,m in enumerate(mods):
        many=head and j<2
        depth=5 if many else (4 if j==3 else 2)
        start='        rows.parallelStream().forEach(row -> {' if many else '        synchronized ('+m+'Batch.class) {'
        stop='        });' if many else '        }'
        # 循环以实际 for 语句数计算，不把并行流迭代算成显式循环。
        stmts=['package demo;','','final class '+m+'Batch {','    static void run() {','        var rows = BatchDao.read();',start]
        for i,v in enumerate('ijklm'[:depth]):
            stmts.append(' '*(12+4*i)+f'for (int {v} = 0; {v} < 2; {v}++) {{')
        source='row' if many else 'rows.size()'
        stmts+=[' '*(12+4*depth)+'BatchDao.save('+source+' + '+' + '.join('ijklm'[:depth])+');']
        for i in reversed(range(depth)):stmts.append(' '*(12+4*i)+'}')
        stmts.extend([stop,'    }','}'])
        (root/(m+'Batch.java')).write_text('\n'.join(stmts)+'\n',encoding='utf-8')
        code='package demo;\n\nfinal class '+m+'Job {\n'
        for i in range(16):
            code+='    @Scheduled("0 '+str(i)+' * * * *")\n    static void tick%02d() {\n        %sBatch.run();\n    }\n'%(i+1,m)
        (root/(m+'Job.java')).write_text(code+'}\n',encoding='utf-8')
def key(symbol):return symbol.split('(')[0].replace('demo.','').replace('#','.')
def digest(x):return hashlib.sha256(json.dumps(x,sort_keys=True,separators=(',',':')).encode()).hexdigest()
def scan(root):
    fs={f.stem:f.read_text(encoding='utf-8').splitlines() for f in sorted((root/'demo').glob('*.java'))}
    rows=subprocess.check_output(['java','-Dfile.encoding=UTF-8',str(P/'FeatureProbe.java'),str(root)],cwd=P,encoding='utf-8')
    nodes={}
    for line in rows.splitlines():
        kind,k,v,path,a,b=line.split('\t')
        name=key(k)
        if kind=='METHOD':
            assert name not in nodes,'样例不接受重载，请使用完整签名进行扩展'
            nodes[name]={'signature':k,'file':Path(path).stem,'start':int(a),'end':int(b),'facts':[]}
            continue
        if kind=='CALL':v=key(v)
        if kind=='Sql':
            kind='READ' if v.startswith('SELECT') else 'WRITE'
            v=v.split()[3 if kind=='READ' else 2]
        nodes[name]['facts'].append({'kind':kind,'value':v,'line':int(a),'end':int(b)})
    return {'files':fs,'nodes':nodes,'hash':digest(fs)[:7]}
def reach(g,root):
    found=set()
    todo=[root]
    while todo:
        k=todo.pop()
        if k in found: continue
        found.add(k)
        todo.extend(x['value'] for x in g['nodes'][k]['facts'] if x['kind']=='CALL')
    return found
def direct(g,key):
    ret=set()
    facts=g['nodes'][key]['facts']
    for x in facts:
        if x['kind'] in ('READ','WRITE','PARALLEL','LOCK','COND'):ret.add(x['kind'])
    depth=max([int(x['value']) for x in facts if x['kind']=='LOOP'] or [0])
    if depth:ret.add('LOOP'+str(depth))
    return ret
def effects(g,k):
    return set().union(*(direct(g,n) for n in reach(g,k)))
def main():
    with tempfile.TemporaryDirectory() as t:
        flight={}
        bulk={}
        for side in ['base','head']:
            flight[side]=scan(P/'fixtures'/side)
            flight[side]['hash']=json.loads((P.parent/'examples'/(side+'.json')).read_text())['source'][:7]
            root=Path(t)/side
            make_batch(root,side=='head')
            bulk[side]=scan(root)
    a,b=flight['base'],flight['head']
    assert direct(b,'FlightService.find')==set()
    for k in ['FlightApi.get','ExportApi.csv']:
        assert 'WRITE' not in effects(a,k) and 'WRITE' in effects(b,k)
    assert effects(a,'SyncJob.run')==effects(b,'SyncJob.run')=={'WRITE'}
    assert [x['line'] for x in b['nodes']['CacheAside.load']['facts'] if x['kind']=='COND']==[6,10]
    a,b=bulk['base'],bulk['head']
    entries=[k for k in a['nodes'] if 'Job.tick' in k]
    assert len(entries)==128
    changed=[k for k in entries if effects(a,k)!=effects(b,k)]
    assert len(changed)==32
    for k in changed:
        assert effects(a,k)-effects(b,k)=={'LOOP2','LOCK'}
        assert effects(b,k)-effects(a,k)=={'PARALLEL','LOOP5'}
        assert reach(a,k)==reach(b,k)
    print('PASS | flight queries gain reachable WRITE; 128 scheduled entries, 32 changed, 96 stable; LOCK removed, PARALLEL added, max loop depth 2 to 5')
    content={'flight':flight,'batch':bulk}
    if '--record' in sys.argv:OUT.write_text(json.dumps(content,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    if json.loads(OUT.read_text(encoding='utf-8'))!=content:raise ValueError('Evidence mismatch')
    print('PASS | feature fixtures match')
if __name__=='__main__':main()
