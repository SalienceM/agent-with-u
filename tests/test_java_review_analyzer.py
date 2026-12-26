"""真实 JDK 只分析受控测试材料，无运行时依赖、目标构建或网络。"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import threading
import unittest
from typing import Any
from unittest.mock import patch

from src.backend.java_review.analyzer import analyze


PROOF = Path(__file__).resolve().parents[1] / 'openspec/changes/add-java-review-workbench/proof'


def sources(root: Path) -> dict[str, bytes]:
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob('*.java')}


class JavaReviewInputTests(unittest.TestCase):
    def test_invalid_file_names_and_cancel_before_spawning(self) -> None:
        with patch('subprocess.Popen', side_effect=AssertionError('unexpected invocation')):
            event = threading.Event()
            for path in ['../Outside.java', '/absolute.java', 'foo\\x.java', 'a/./x.java']:
                with self.assertRaises(ValueError):
                    analyze({path: b''}, event)
            event.set()
            with self.assertRaisesRegex(ValueError, 'cancelled'):
                analyze({'A.java': b''}, event)


@unittest.skipUnless(shutil.which('javac'), '需要可用的 JDK 17+')
class JavaReviewAnalyzerTests(unittest.TestCase):
    def test_flight_repeatable_source_positions_and_calls(self) -> None:
        files = sources(PROOF / 'fixtures/head')
        results = [analyze(files, threading.Event()) for _ in range(3)]
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[1], results[2])
        methods = {m['id']: m for m in results[0]['methods']}
        self.assertEqual(results[0]['diagnostics'], [])
        self.assertEqual(len(methods), 10)
        self.assertEqual(sum(len(m['calls']) for m in methods.values()), 8)
        self.assertEqual(sum(bool(m['entries']) for m in methods.values()), 3)
        load = methods['demo.CacheAside#load(java.lang.String)']
        self.assertEqual([s['line'] for s in load['steps'] if s['kind'] == 'COND'], [6, 10])
        self.assertEqual([s['line'] for s in load['steps'] if s['kind'] == 'RETURN'], [7, 13])
        put = load['calls'][-1]
        self.assertEqual(put['line'], 11)
        self.assertIn('row != null', put['context'])
        write = methods[put['target']]['features'][0]
        self.assertEqual((write['kind'], write['value'], write['line']), ('WRITE', 'flight_cache', 9))
        self.assertEqual(methods['demo.FlightService#find(java.lang.String)']['features'], [])
        for method in methods.values():
            text = files[method['file']].decode().splitlines()
            for item in [method, *method['calls'], *method['features'], *method['steps']]:
                self.assertTrue(1 <= item['line'] <= item['end'] <= len(text))
            self.assertTrue(all(c['target'] in methods for c in method['calls']))

    def test_batch_and_control_context(self) -> None:
        make_batch = runpy.run_path(str(PROOF / 'trace_features.py'))['make_batch']
        sides: list[dict[str, Any]] = []
        for head in (False, True):
            with tempfile.TemporaryDirectory() as tmp:
                make_batch(Path(tmp), head)
                data = analyze(sources(Path(tmp)), threading.Event())
                self.assertFalse(data['diagnostics'])
                sides.append({m['id']: m for m in data['methods']})
        base, head = sides
        entries = [key for key, row in base.items() if row.get('entry')]
        self.assertEqual(len(entries), 128)
        self.assertEqual(set(base), set(head))
        for mid in base:
            self.assertEqual([c['target'] for c in base[mid]['calls']], [c['target'] for c in head[mid]['calls']])
        changed = {key for key in base if base[key]['bodyHash'] != head[key]['bodyHash']}
        self.assertEqual(len(changed), 2)
        self.assertEqual(sum(base[k]['calls'][0]['target'] in changed for k in entries), 32)
        for key in changed:
            for side, expected, depth in ((base, 'LOCK', 2), (head, 'PARALLEL', 5)):
                features = side[key]['features']
                self.assertIn((expected, 6), [(f['kind'], f['line']) for f in features])
                self.assertEqual(max(int(f['value']) for f in features if f['kind'] == 'LOOP'), depth)
                self.assertIn('循环', side[key]['calls'][-1]['context'])

    def test_missing_dependencies_and_overloads_are_not_guesses(self) -> None:
        java = b'''package app;
            import org.springframework.web.bind.annotation.*;
            @RequestMapping(path="/users") class Users {
                @GetMapping("/{id}") void load(long id) { load(3); MissingApi.save(); }
                void load(int other) {}
                static class Worker { @Scheduled(cron="0 0 2 * * *") void tick() {} }
            }
            interface Storage { int count(String key); }
            class A implements Storage { public int count(String key) {return 0;} }
            class B implements Storage { public int count(String key) {return 1;} }
            class Ambiguous { void run(){ f(null); } void f(String n){} void f(Integer n){} }
            '''
        data = analyze({'generated-sources/app/Users.java': java, 'broken.java': b'class Broken {',
                        'bad.java': b'\xff'}, threading.Event())
        self.assertGreater(data['errors'], 0)
        self.assertEqual(set(data['incompleteFiles']), {'generated-sources/app/Users.java', 'broken.java', 'bad.java'})
        methods = {m['id']: m for m in data['methods']}
        load = methods['app.Users#load(long)']
        self.assertEqual(load['entry'], 'GET /users/{id}')
        self.assertTrue(methods['app.Users$Worker#tick()']['entry'].startswith('CRON '))
        self.assertEqual([c['target'] for c in load['calls']], ['app.Users#load(int)'])
        self.assertTrue(any('MissingApi' in msg for msg in load['unknowns']))
        self.assertEqual(methods['app.Ambiguous#run()']['calls'], [])
        self.assertTrue(methods['app.Ambiguous#run()']['unknowns'])
        self.assertEqual(methods['app.Storage#count(java.lang.String)']['candidates'],
                         ['app.A#count(java.lang.String)', 'app.B#count(java.lang.String)'])

    def test_mapper_static_and_dynamic_sql_and_hostile_xml(self) -> None:
        files = {
            'UserDao.java': b'interface UserDao {void update();void page();void find();}',
            'mapper.xml': b'''<!DOCTYPE mapper SYSTEM "https://example.invalid/mapper.dtd">
            <mapper namespace="UserDao">
            <update id="update">update users set state=#{state} where id=#{id}</update>
            <select id="page">select * from ${table}</select>
            <select id="find">select * from users <if test="name">where name=#{name}</if></select>
            </mapper>''',
            'unknown.xml': b'<!DOCTYPE mapper [<!ENTITY secret "ignored">]><mapper namespace="UserDao"/>',
        }
        data = analyze(files, threading.Event())
        self.assertEqual(data['incompleteFiles'], ['unknown.xml'])
        methods = {m['name']: m for m in data['methods']}
        sql = methods['update']['features'][0]
        self.assertEqual((sql['kind'], sql['value'], sql['file'], sql['line']), ('WRITE', 'users', 'mapper.xml', 3))
        self.assertEqual(len(sql['sqlHash']), 64)
        self.assertEqual(data['sourceHashes']['mapper.xml'], hashlib.sha256(files['mapper.xml']).hexdigest())
        self.assertIn(b'update users', files['mapper.xml'].splitlines()[sql['line'] - 1])
        for name in ['page', 'find']:
            self.assertTrue(methods[name]['unknowns'])
            self.assertFalse(methods[name]['features'])

    def test_java_options_isolated_and_empty_tree_has_matching_toolchain(self) -> None:
        with patch.dict(os.environ, {'JDK_JAVA_OPTIONS': '--invalid-flag', 'JAVA_TOOL_OPTIONS': '--invalid-flag'}):
            empty = analyze({}, threading.Event())
            data = analyze({'Test.java': b'class Test { void run() {} }'}, threading.Event())
        self.assertEqual(empty['jdk'], data['jdk'])
        self.assertEqual(empty['methods'], [])
        self.assertEqual(data['methods'][0]['name'], 'run')

    def test_nested_executable_depth_and_position_only_edits(self) -> None:
        source = b'''class Job {
            void run() {
                for (int i=0; i<5; ++i) {
                    Runnable r = new Runnable() { public void run() { while(true) break; } };
                    Runnable s = () -> { while(true) break; };
                }
            }
        }'''
        name = '工程/Job.java'
        shifted = b'\xef\xbb\xbf\r\n\r\n' + source.replace(b'\n', b'\r\n')
        old, new = [analyze({name: text}, threading.Event()) for text in (source, shifted)]
        self.assertEqual(old['sourceHashes'][name], hashlib.sha256(source).hexdigest())
        self.assertEqual(new['sourceHashes'][name], hashlib.sha256(shifted).hexdigest())
        self.assertNotEqual(old['sourceHashes'], new['sourceHashes'])
        a, b = old['methods'], new['methods']
        self.assertEqual(len(a), 2)
        for left, right in zip(a, b):
            self.assertEqual(left['bodyHash'], right['bodyHash'])
            self.assertEqual(left['file'], name)
            self.assertEqual(left['line'] + 2, right['line'])
            self.assertEqual({f['value'] for f in left['features'] if f['kind'] == 'LOOP'}, {'1'})

    def test_spring_declarations_without_dependencies_and_generation_gaps(self) -> None:
        name = 'src/main/java/app/Api.java'
        source = b'''package app;
import org.springframework.web.bind.annotation.*;
import org.apache.ibatis.annotations.Select;
import lombok.Data;
import lombok.Getter;
@RestController @RequestMapping("/v1")
class Api {
    Service service;
    @RequestMapping(path="/orders", method=RequestMethod.GET)
    String load(int id) { return service.find(id); }
}
interface Service { String find(int id); }
class Local implements Service { public String find(int id) { return "local"; } }
class Db implements Service {
    Repo repo;
    public String find(int id) { return repo.fetch(id); }
}
@org.apache.ibatis.annotations.Mapper
interface Repo {
    @Select("select name from orders where id=#{id}") String fetch(int id);
    @Select("select * from ${table}") String dynamic();
}
@Data class User { @Getter private String name; }
@org.mapstruct.Mapper interface Translator { User convert(String id); }
'''
        files = {name: source, 'pom.xml': b'<project/>',
                 'GeneratedSource.java': b'@javax.annotation.processing.Generated("fixture") class GeneratedSource {}',
                 'Plain.java': b'@interface Data {} @Data class Plain { String s="@Generated"; /* @Getter */ }'}
        facts = analyze(files, threading.Event())
        self.assertEqual(set(facts['incompleteFiles']), {name, 'GeneratedSource.java'})
        notices = '\n'.join(facts['diagnostics'])
        for marker in ('@Data', '@Getter', '@org.mapstruct.Mapper', '@javax.annotation.processing.Generated'):
            self.assertIn(marker, notices)
        self.assertNotIn('@org.apache.ibatis.annotations.Mapper', notices)
        self.assertNotIn('Plain.java', notices)
        self.assertEqual(facts['sourceHashes'], {k: hashlib.sha256(v).hexdigest() for k, v in files.items()})
        methods = {m['id']: m for m in facts['methods']}
        self.assertNotIn('app.User#getName()', methods)
        route = methods['app.Api#load(int)']
        self.assertEqual(route['entry'], 'GET /v1/orders')
        self.assertTrue(route['unknowns'])
        self.assertEqual([c['target'] for c in route['calls']], ['app.Service#find(int)'])
        self.assertEqual(methods['app.Service#find(int)']['candidates'], ['app.Db#find(int)', 'app.Local#find(int)'])
        mapper = methods['app.Repo#fetch(int)']
        self.assertTrue(mapper['unknowns'])
        declaration = mapper['features'][0]
        self.assertEqual((declaration['kind'], declaration['value']), ('READ', 'orders'))
        self.assertIn(b'from orders', source.splitlines()[declaration['line'] - 1])
        self.assertIn(b'service.find', source.splitlines()[route['calls'][0]['line'] - 1])
        self.assertEqual(methods['app.Repo#dynamic()']['features'], [])
        self.assertTrue(methods['app.Repo#dynamic()']['unknowns'])

    def test_cancel_running_process(self) -> None:
        event = threading.Event()
        spawn = subprocess.Popen
        started: list[subprocess.Popen] = []

        def start(*args: Any, **kwargs: Any) -> subprocess.Popen:
            started.append(spawn(*args, **kwargs))
            event.set()
            return started[0]

        with patch('subprocess.Popen', side_effect=start):
            with self.assertRaisesRegex(ValueError, 'cancelled'):
                analyze({'A.java': b'class A {}'}, event)
        self.assertIsNotNone(started[0].poll())
