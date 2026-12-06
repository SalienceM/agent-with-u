const test = require('node:test');
const assert = require('node:assert/strict');
const {
  formatCodexFileCitations,
  markdownHtmlWithOutline,
  markdownToHtml,
} = require('../../.home-test-dist/utils/markdown.js');

test('only complete Markdown Mermaid fences opt into chat diagrams, including nested blocks', () => {
  const graph = 'flowchart TD\n A[开始] --> B[结束]';
  const fence = '```mermaid\n' + graph + '\n```';
  const scope = 'data-diagram-block="chat"';
  for (const src of [fence, '> ' + fence.replaceAll('\n', '\n> '), '- 图\n\n  ' + fence.replaceAll('\n', '\n  '),
    '~~~~MERMAID\n' + graph + '\n~~~~~']) {
    assert.ok(markdownToHtml(src, 'chat').includes(scope));
    assert.ok(!markdownToHtml(src).includes(scope));
    assert.match(markdownToHtml(src), /<code class="hljs">flowchart TD/);
  }
  for (const src of [fence.slice(0, -1), fence.replace('```mermaid', '````mermaid'),
    '````markdown\n' + fence + '\n````', fence.replace('```mermaid', '```text')]) {
    assert.ok(!markdownToHtml(src, 'chat').includes(scope));
  }
});

test('chat promotes supported design fences and keeps ordinary examples literal', () => {
  const examples = [
    ['graphviz', ['DOT', 'graphviz', ''], 'strict digraph "依赖图" { A -> B }'],
    ['plantuml', ['plantuml', 'puml', ''], '@startuml\nA -> B : 保存\n@enduml'],
    ['plantuml', [''], '@startwbs\n* 发布\n** 验收\n@endwbs'],
    ['mermaid', ['mmd', ''], 'sequenceDiagram\nA->>B: 保存'],
    ['svg', ['svg', ''], '<svg viewBox="0 0 80 40"><text>A &amp; B</text></svg>'],
  ];
  for (const [format, tags, code] of examples) for (const tag of tags) {
    const fence = '```' + tag + '\n' + code + '\n```';
    const html = markdownToHtml(fence, 'chat');
    assert.ok(html.includes(`data-diagram-format="${format}"`));
    if (format === 'svg') {
      assert.ok(html.includes('&lt;svg'));
      assert.ok(!html.includes('<svg'));
    }
    for (const source of [fence.slice(0, -1), '```text\n' + code + '\n```', '````markdown\n' + fence + '\n````']) {
      assert.doesNotMatch(markdownToHtml(source, 'chat'), /data-diagram-block=/);
    }
  }
  for (const code of ['graph = read()', 'pie charts are a common example', 'journey to the store']) {
    assert.doesNotMatch(markdownToHtml('```\n' + code + '\n```', 'chat'), /data-diagram-block=/);
  }
});

test('Codex file citations preserve the filename, purpose and exact workbook locator', () => {
  const path = 'C:/Users/测试人员/工作 目录/指数 (12月) 报表.xlsx';
  const source = `:codex-file-citation{path="${path}" artifact_kind="workbook" purpose="source" sheet="1" range="A9:G9"}`;
  const other = source.replace('A9:G9', 'A15:G15').replace(':codex-', '::codex-');
  const output = `:codex-file-citation{purpose='output' path='${path}' artifact_kind="workbook"}`;
  const html = markdownToHtml(`比较${source}${other}。\n\n${output}`);
  assert.equal((html.match(/class="md-file-citation"/g) || []).length, 3);
  assert.ok(html.includes(`data-citation-path="${path}"`));
  assert.match(html, /指数 \(12月\) 报表\.xlsx<\/span>/);
  assert.match(html, />来源<\/span>/);
  assert.match(html, />产出<\/span>/);
  assert.match(html, />1!A9:G9<\/span>/);
  assert.match(html, />1!A15:G15<\/span>/);
  assert.doesNotMatch(html, /codex-file-citation\{|href=|target=/);
});

test('Codex path and locator text are escaped and unknown fields cannot become HTML attributes', () => {
  const path = String.raw`C:\财务\A & B\明细.xlsx`;
  const markup = `:codex-file-citation{path="${path}" sheet='收支 & "<img>"' range="B9" onpointerover="evil" __proto__="bad"}`;
  const html = markdownToHtml(markup);
  assert.ok(html.includes(String.raw`data-citation-path="C:\财务\A &amp; B\明细.xlsx"`));
  assert.match(html, /收支 &amp; &quot;&lt;img&gt;&quot;!B9/);
  assert.doesNotMatch(html, /<img|onpointerover|__proto__|href=/);
  assert.match(markdownToHtml(':codex-file-citation{path="javascript:alert(1)"}'), /data-citation-path=/);
  assert.doesNotMatch(markdownToHtml(':codex-file-citation{path="javascript:alert(1)"}'), /href=|src=/);
});

test('streaming, malformed and code examples do not create a partial or executable citation', () => {
  const citation = ':codex-file-citation{path="C:/工作/{已核实}/<report>.xlsx" sheet="1" range="B9"}';
  for (let i = 1; i < citation.length; i++) {
    const fragment = markdownToHtml(citation.slice(0, i));
    assert.doesNotMatch(fragment, /class="md-file-citation"|<report>|md-render-warning/);
  }
  const examples = ['`' + citation + '`', '```text\n' + citation + '\n```', '    ' + citation,
    '<code>' + citation + '</code>', '\\' + citation, '\\:' + citation];
  for (const example of examples) assert.doesNotMatch(markdownToHtml(example), /class="md-file-citation"/);
  const malformed = ':codex-file-citation{path="bad" path="duplicate"}';
  const mixed = markdownToHtml(malformed + citation);
  assert.match(mixed, /:codex-file-citation\{path=&quot;bad&quot;/);
  assert.equal((mixed.match(/class="md-file-citation"/g) || []).length, 1);
  for (const separator of ['', '\n', '\r\n']) {
    const incomplete = ':codex-file-citation{path="missing';
    const followed = incomplete + separator + citation;
    assert.equal((markdownToHtml(followed).match(/class="md-file-citation"/g) || []).length, 1);
    assert.equal(formatCodexFileCitations(followed), incomplete + separator + '【文件 · <report>.xlsx · 1!B9】');
  }
});

test('plain text results format only citation tokens and retain source text around them', () => {
  const cite = ':codex-file-citation{path="/目录/A.pdf" purpose="source"}';
  const document = ':codex-file-citation{page_number="4" path="/目录/D.docx" purpose="source"}';
  const code = '```text\r\n' + cite + '\r\n```';
  const text = `**结论** ${cite} / \`${cite}\`\r\n\r\n${code}\r\n\r\n> ${document}`;
  assert.equal(formatCodexFileCitations(text), `**结论** 【来源 · A.pdf】 / \`${cite}\`\r\n\r\n${code}\r\n\r\n> 【来源 · D.docx · 第 4 页】`);
  const slide = ':codex-file-citation{path="returnedArtifact" mode="live" artifact_kind="presentation" page_id="slide_3"}';
  assert.match(markdownToHtml(slide), /data-citation-mode="live"/);
  assert.match(formatCodexFileCitations(slide), /幻灯片 slide_3/);
  const object = ':codex-file-citation{path="/src.xlsx" sheet="图表" object_id="chart-01" label="年度趋势"}';
  assert.match(formatCodexFileCitations(object), /图表!chart-01 · 年度趋势/);
});

test('GFM tables retain structure, alignment, empty cells and inline formatting', () => {
  const html = markdownToHtml('| Left | Center | Right |\n| :--- | :---: | ---: |\n| **bold** | `x` | [link](https://example.test) |\n| a\\|b | | end |');
  assert.equal((html.match(/class="md-table-wrap"/g) || []).length, 1);
  assert.match(html, /role="region"[^>]*tabindex="0"><table class="md-table">/);
  for (const align of ['left', 'center', 'right']) {
    assert.match(html, new RegExp(`<th align="${align}">`));
    assert.match(html, new RegExp(`<td align="${align}">`));
  }
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code class="md-code-inline">x<\/code>/);
  assert.match(html, /a\|b/);
  assert.match(html, /<td align="center"><\/td>/);
});

test('link and image metadata preserve entities without attribute injection', () => {
  const html = markdownToHtml('[中文](<https://example.test/a b?q=1&x=2> \'A "quote" &amp; B\')\n\n![A "quote" &amp; B](https://example.test/a.png \'图 "标题"\')');
  assert.match(html, /href="https:\/\/example.test\/a b\?q=1&amp;x=2"/);
  assert.match(html, /title="A &quot;quote&quot; &amp; B"/);
  assert.match(html, /alt="A &quot;quote&quot; &amp; B" title="图 &quot;标题&quot;"/);
  assert.doesNotMatch(html, /&amp;(?:amp|quot);/);
  const skill = markdownToHtml('![原图](http://127.0.0.1:9999/api/skill-images/fixture.png "说明")');
  assert.match(skill, /data-skill-file="fixture.png" alt="原图" title="说明"/);
  assert.doesNotMatch(skill, /src=|127\.0\.0\.1/);
});

test('code language metadata stays outside copyable code and unknown languages escape', () => {
  const html = markdownToHtml('```js title="demo"\nconst answer = 42;\n```');
  assert.match(html, /<span class="md-code-lang">js title=&quot;demo&quot;<\/span><code class="hljs">/);
  assert.match(html, /class="hljs-keyword">const/);
  const unknown = markdownToHtml('```unknown <span>info</span>\n<unsafe> & "text"\n```');
  assert.match(unknown, /unknown &lt;span&gt;info&lt;\/span&gt;/);
  assert.match(unknown, /<code class="hljs">&lt;unsafe&gt; &amp; &quot;text&quot;<\/code>/);
});

test('highlight failure degrades only that code block', () => {
  const hljs = require('highlight.js');
  const original = hljs.highlight;
  try {
    hljs.highlight = () => { throw new Error('synthetic highlighter failure'); };
    const html = markdownToHtml('# Before\n\n```js\nconst x = "<tag>";\n```\n\n**after**');
    assert.match(html, /<h1/);
    assert.match(html, /const x = &quot;&lt;tag&gt;&quot;;/);
    assert.match(html, /<strong>after<\/strong>/);
    assert.doesNotMatch(html, /md-render-warning/);
  } finally { hljs.highlight = original; }
});

test('standard syntax and streaming prefixes keep final structure', () => {
  const source = '# Heading\n\n3. third\n4. fourth\n   - nested\n\n- [x] done\n- [ ] pending\n\n> first\n>\n> second\n\n**bold** *italic* ~~old~~\n\n---\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```text\n  indent\n```\n\n[line](https://example.test)\nnext';
  for (let i = 1; i < source.length; i += 7) assert.doesNotThrow(() => markdownToHtml(source.slice(0, i)));
  const html = markdownToHtml(source);
  assert.match(html, /<ol start="3">/);
  assert.match(html, /fourth<ul>/);
  assert.match(html, /input checked="" disabled="" type="checkbox"/);
  assert.match(html, /<blockquote class="md-blockquote"><p>first<\/p>\n<p>second<\/p>/);
  assert.match(html, /<strong>bold<\/strong> <em>italic<\/em> <del>old<\/del>/);
  assert.match(html, /<hr class="md-hr">/);
  assert.match(html, /<br>next/);
  assert.equal(markdownToHtml(JSON.parse(JSON.stringify(source))), html);
});

test('parser exception retains a bounded escaped fallback', () => {
  const { marked } = require('marked');
  const original = marked.parse;
  const originalError = console.error;
  try {
    marked.parse = () => { throw new Error('synthetic parser failure'); };
    console.error = () => {};
    const html = markdownToHtml('<script>example</script>' + 'x'.repeat(210000));
    assert.match(html, /md-render-warning/);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /内容过长/);
    assert.ok(html.length < 201000);
    assert.doesNotMatch(html, /<script>/);
  } finally { marked.parse = original; console.error = originalError; }
});

test('large inline images bypass marked tokenization without losing the image', () => {
  // marked v9 本身在约 8MB 的 data URI 上会触发 Maximum call stack size exceeded。
  const payload = 'A'.repeat(8 * 1024 * 1024);
  const html = markdownToHtml(
    `before\n\n![generated](data:image/png;base64,${payload})\n\nafter`,
  );

  assert.match(html, /before/);
  assert.match(html, /after/);
  assert.match(html, /<img src="data:image\/png;base64,/);
  assert.match(html, /alt="generated"/);
  assert.doesNotMatch(html, /AWUINLINEIMAGEPLACEHOLDER/);
  const source = `![generated](data:image/png;base64,${payload})\r\n\r\n:codex-file-citation{path='/x/output.pdf' purpose='output'}`;
  assert.equal(formatCodexFileCitations(source), `![generated](data:image/png;base64,${payload})\r\n\r\n【产出 · output.pdf】`);
});

test('malformed inline image payload is removed before markdown parsing', () => {
  const html = markdownToHtml(
    `before\n\n![broken](data:image/png;base64,${'A'.repeat(256 * 1024)}`,
  );

  assert.match(html, /内联图片数据不完整/);
  assert.doesNotMatch(html, /A{1000}/);
});

test('protected inline images retain optional titles and remain literal in code', () => {
  const source = '![A &amp; B](data:image/png;base64,AAAA "说明 (含括号) \\"引号\\"")';
  const html = markdownToHtml(source);
  assert.match(html, /src="data:image\/png;base64,AAAA" alt="A &amp; B" title="说明 \(含括号\) &quot;引号&quot;"/);
  const code = markdownToHtml('```text\n' + source + '\n```');
  assert.doesNotMatch(code, /<img/);
  assert.match(code, /!\[A &amp;amp; B\]/);
  assert.match(code, /data:image\/png;base64,AAAA/);
});

test('document outline injects unique anchors and keeps rendered heading text', () => {
  const rendered = markdownHtmlWithOutline(markdownToHtml(
    '# Overview\n\n## **Install** & use\n\n## **Install** & use',
  ));

  assert.deepEqual(rendered.outline.map(({ id, level, title }) => ({ id, level, title })), [
    { id: 'awu-md-heading-1', level: 1, title: 'Overview' },
    { id: 'awu-md-heading-2', level: 2, title: 'Install & use' },
    { id: 'awu-md-heading-3', level: 2, title: 'Install & use' },
  ]);
  assert.match(rendered.html, /id="awu-md-heading-1" tabindex="-1"/);
  assert.match(rendered.html, /id="awu-md-heading-3" tabindex="-1"/);
});
