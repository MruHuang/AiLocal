// 對話頁核心函式的單元測試（不需套件）：node tests/chat-core.test.mjs
import { inflateRawSync } from 'node:zlib';
import {
  extractCodeBlocks, codeFiles, mergeFiles, inferNames, chatFiles, folderSkipReason, isIgnoredDir,
  langForPath, tokensForSize, folderTreeText, writableFiles, resolveRel, moduleImports, bundleModule,
  buildCheckPage, checkHarness, checkProblems, cleanCheckMessage, unmetExpectations, planSyncChecks,
  syncCheckProblems, syncCheckSummary, safePath, crc32, makeZip, estimateTokens, estimateMessages, fitHistory, replyReserve,
  alignToFolder, activityAdvice
} from '../src/LocalAiGateway/wwwroot/chat-core.js';

let failed = 0;
function ok(cond, name) { if (cond) return; failed++; console.log('FAIL', name); }
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), name + '：得到 ' + JSON.stringify(a) + '，預期 ' + JSON.stringify(b)); }

// ---------- 檔名 ----------
eq(safePath('src\\App\\Program.cs'), 'src/App/Program.cs', '反斜線');
eq(safePath('C:\\proj\\a.js'), 'proj/a.js', '磁碟代號');
eq(safePath('../../etc/passwd.txt'), 'etc/passwd.txt', '上層目錄');
eq(safePath('/abs/x.py'), 'abs/x.py', '絕對路徑');
eq(safePath('8.0.1'), '', '版本號不是檔名');
eq(safePath('hello world'), '', '沒有副檔名');
eq(safePath('`index.html`:'), 'index.html', '去掉標記');
eq(safePath('Dockerfile'), 'Dockerfile', 'Dockerfile');

// ---------- 取出程式碼 ----------
const md = [
  '先建立專案：', '', '```bash', 'dotnet new console -n Demo', '```', '',
  '### `src/Program.cs`', '', '```csharp', 'Console.WriteLine("哈囉");', '```', '',
  '**檔案：index.html**', '```html', '<h1>標題</h1>', '```', '',
  '```js title="app.js"', 'console.log(1);', '```', '',
  '```python', '# tools/calc.py', 'print(1)', '```', '',
  '再來一段沒有名字的：', '```csharp', 'class A {}', '```', '',
  '執行結果：', '```', '哈囉', '```', '',
  '3. style.css：', '```css', 'body { margin: 0 }', '```'
].join('\n');
const blocks = extractCodeBlocks(md);
eq(blocks.map(b => b.name), ['code-1.sh', 'src/Program.cs', 'index.html', 'app.js', 'tools/calc.py', 'code-2.cs', 'code-3.txt', 'style.css'], '區塊檔名');
eq(blocks[1].code, 'Console.WriteLine("哈囉");\n', '內容與結尾換行');
eq(blocks.map(b => b.named), [false, true, true, true, true, false, false, true], 'named');
eq(codeFiles(md).map(b => b.name), ['src/Program.cs', 'index.html', 'app.js', 'tools/calc.py', 'code-2.cs', 'style.css'], '略過指令與輸出');
eq(codeFiles('```bash\nnpm i\n```').map(b => b.name), ['code-1.sh'], '只有指令時仍保留');
eq(extractCodeBlocks('沒有程式碼'), [], '沒有區塊');

// 被截斷的回答：最後一個區塊沒有結尾
const cut = extractCodeBlocks('`a.cs`\n```csharp\nclass A {\n  void M() {');
eq([cut.length, cut[0].name, cut[0].partial, cut[0].code], [1, 'a.cs', true, 'class A {\n  void M() {\n'], '未結束的區塊');
// 區塊裡有較短的圍欄、波浪號圍欄、縮排圍欄
eq(extractCodeBlocks('````md\n```js\nx\n```\n````')[0].code, '```js\nx\n```\n', '巢狀圍欄');
eq(extractCodeBlocks('~~~py\nprint(1)\n~~~')[0].name, 'code-1.py', '波浪號');
eq(extractCodeBlocks('1. 步驟\n   ```js\n   let a;\n   ```')[0].code, 'let a;\n', '清單裡的縮排');
// 同名
eq(extractCodeBlocks('`a.js`\n```js\n1\n```\n`a.js`\n```js\n2\n```').map(b => b.name), ['a.js', 'a-2.js'], '同一則回答重複檔名');
eq(extractCodeBlocks('```Program.cs\nx\n```')[0].name, 'Program.cs', '語言欄位直接寫檔名');
eq(extractCodeBlocks('```csharp Models/User.cs\nx\n```')[0].name, 'Models/User.cs', '語言後面接檔名');
eq(extractCodeBlocks('這是 .NET 8.0 的寫法：\n```csharp\nx\n```')[0].named, false, '說明文字不當檔名');
eq(extractCodeBlocks('<!-- index.html -->'.length ? '```html\n<!-- index.html -->\n<p></p>\n```' : '')[0].name, 'index.html', 'HTML 註解檔名');

// ---------- 多則回答合併 ----------
const merged = mergeFiles([
  codeFiles('`a.js`\n```js\nold\n```\n```js\nfirst\n```'),
  codeFiles('`A.js`\n```js\nnew\n```\n```js\nsecond\n```\n`b.css`\n```css\nx\n```')
]);
eq(merged.map(f => [f.name, f.code.trim()]), [['a.js', 'new'], ['code-1.js', 'first'], ['code-1-2.js', 'second'], ['b.css', 'x']], '後面的版本取代前面');

// ---------- zip ----------
eq(crc32(new TextEncoder().encode('123456789')), 0xCBF43926, 'CRC32 標準測試值');
const zip = makeZip([{ name: 'src/程式.cs', code: 'class 類別 {}\n' }, { name: 'index.html', code: '<p>嗨</p>\n' }], new Date(2026, 11, 29, 10, 30, 0));
const dv = new DataView(zip.buffer);
eq(dv.getUint32(0, true), 0x04034b50, '本機檔頭');
const eocd = zip.length - 22;
eq([dv.getUint32(eocd, true), dv.getUint16(eocd + 10, true)], [0x06054b50, 2], '結尾記錄與檔案數');
// 照中央目錄讀回每個檔案，比對名稱、內容與 CRC
const dec = new TextDecoder();
let p = dv.getUint32(eocd + 16, true);
const read = [];
for (let i = 0; i < 2; i++) {
  ok(dv.getUint32(p, true) === 0x02014b50, '中央目錄簽章');
  const size = dv.getUint32(p + 24, true), nameLen = dv.getUint16(p + 28, true), local = dv.getUint32(p + 42, true);
  const name = dec.decode(zip.subarray(p + 46, p + 46 + nameLen));
  const lNameLen = dv.getUint16(local + 26, true);
  const data = zip.subarray(local + 30 + lNameLen, local + 30 + lNameLen + size);
  ok(crc32(data) === dv.getUint32(p + 16, true), 'CRC 相符 ' + name);
  ok((dv.getUint16(p + 8, true) & 0x0800) !== 0, 'UTF-8 旗標');
  read.push([name, dec.decode(data)]);
  p += 46 + nameLen;
}
eq(read, [['src/程式.cs', 'class 類別 {}\n'], ['index.html', '<p>嗨</p>\n']], 'zip 內容讀回');
ok(typeof inflateRawSync === 'function', 'zlib 可用');

// ---------- token 估算與修剪 ----------
eq(estimateTokens('你好世界'), 3, '中文一字約 0.7 個');
eq(estimateTokens('abcdefg'), 2, '英文約 3.8 字元一個');
eq(estimateTokens(''), 0, '空字串');
ok(estimateMessages([{ role: 'user', content: 'x', images: ['a', 'b'] }]) > 1600, '圖片另計');
eq([replyReserve(16384), replyReserve(65536), replyReserve(4096)], [6554, 12000, 3000], '保留給回答的空間');

function turn(n, size) { return [{ role: 'user', content: 'Q' + n + ' ' + 'x'.repeat(size) }, { role: 'assistant', content: 'A' + n + ' ' + 'y'.repeat(size) }]; }
let hist = [];
for (let i = 1; i <= 10; i++) hist = hist.concat(turn(i, 3500));   // 每則約 1000 token
hist.push({ role: 'user', content: '最新的問題' });

let fit = fitHistory(hist, 100000, 0, 0);
eq([fit.skip, fit.messages.length, fit.clipped], [0, 21, false], '放得下就不動');

fit = fitHistory(hist, 10000, 0, 500);
ok(fit.skip > 0 && fit.skip % 2 === 0, '從使用者的訊息開始');
ok(500 + estimateMessages(fit.messages) <= 10000 * 0.6 + 1100, '降到六成附近');
eq(fit.messages[fit.messages.length - 1].content, '最新的問題', '最後一則保留');
eq(fit.messages[0].role, 'user', '開頭是使用者');

// 先前決定的 skip 會沿用，沒超過就不再多丟
const again = fitHistory(hist.concat([{ role: 'assistant', content: 'ok' }, { role: 'user', content: '再問' }]), 10000, fit.skip, 500);
eq(again.skip, fit.skip, '沿用 skip');

// 接續被截斷的長回答：只剩「回答＋提問」仍太長時保留回答的結尾
const long = [{ role: 'user', content: '寫一個很長的程式' }, { role: 'assistant', content: 'START ' + 'z'.repeat(70000) + ' THE-END' }, { role: 'user', content: '繼續' }];
fit = fitHistory(long, 8000, 0, 300);
eq([fit.messages.length, fit.clipped, fit.messages[1].role], [2, true, 'user'], '保留最後兩則並裁切');
ok(fit.messages[0].content.endsWith('THE-END') && !fit.messages[0].content.includes('START'), '留下結尾');
ok(300 + estimateMessages(fit.messages) <= 8000, '裁切後放得下');
eq(long[1].content.length, 70014, '不改動原本的訊息');

eq(fitHistory([{ role: 'user', content: 'x'.repeat(99999) }], 100, 0, 0).messages.length, 1, '只有一則時照送');
eq(fitHistory(hist, 10000, 999, 0).messages.length >= 1, true, 'skip 超出範圍');

// ---------- 從前文推斷檔名 ----------
const convo = [
  { role: "user", content: "給我三個檔案" },
  { role: "assistant", content: "### index.html\n```html\n<p>1</p>\n```\n### js/app.js\n```javascript\nold();\n```\n### js/util.js\n```javascript\nu();\n```" },
  { role: "user", content: "把 js/app.js 改成顯示時間" },
  { role: "assistant", content: "```javascript\nnow();\n```" },
  { role: "user", content: "標題改成紅色" },
  { role: "assistant", content: "```html\n<p style=\"color:red\">1</p>\n```\n```javascript\nwhich();\n```" }
];
const per = chatFiles(convo);
eq(per.map(l => l && l.map(f => f.name)), [null, ["index.html", "js/app.js", "js/util.js"], null, ["js/app.js"], null, ["index.html", "code-2.js"]], "提問提到的檔案／唯一同副檔名／兩個都可能時不猜");
eq(mergeFiles(per.filter(Boolean)).map(f => [f.name, f.code.trim()]), [["index.html", "<p style=\"color:red\">1</p>"], ["js/app.js", "now();"], ["js/util.js", "u();"], ["code-2.js", "which();"]], "合併後是最新版本");
eq(inferNames([{ name: "code-1.py", named: false, code: "x", lang: "python" }], ["a.js"], "").map(f => f.name), ["code-1.py"], "沒有同副檔名就不動");
eq(inferNames([{ name: "code-1.js", named: false, code: "1", lang: "js" }, { name: "code-2.js", named: false, code: "2", lang: "js" }], ["a.js"], "").map(f => f.name), ["a.js", "code-2.js"], "同一個檔名不會用兩次");

// ---------- 附加資料夾 ----------
eq([folderSkipReason('src/Program.cs', 1200), folderSkipReason('README.md', 10), folderSkipReason('Dockerfile', 10), folderSkipReason('.gitignore', 10)], ['', '', '', ''], '文字檔可以附加');
eq(folderSkipReason('bin/Debug/app.dll', 10), '建置產物或套件資料夾', 'bin');
eq(folderSkipReason('web/node_modules/x/index.js', 10), '建置產物或套件資料夾', '巢狀 node_modules');
eq(folderSkipReason('Bin/x.cs', 10), '建置產物或套件資料夾', '資料夾名稱不分大小寫');
eq(folderSkipReason('binary/x.cs', 10), '', '名稱只是開頭相同不算');
eq(folderSkipReason('logo.png', 10), '不是文字檔', '圖片');
eq(folderSkipReason('app.exe', 10), '不是文字檔', '執行檔');
eq(folderSkipReason('package-lock.json', 10), '自動產生的檔案', 'lock 檔');
eq(folderSkipReason('wwwroot/lib/jquery.min.js', 10), '自動產生的檔案', '壓縮過的 JS');
eq(folderSkipReason('Form1.Designer.cs', 10), '自動產生的檔案', 'Designer');
eq(folderSkipReason('big.sql', 600 * 1024), '超過 512KB', '太大');
eq(folderSkipReason('empty.cs', 0), '空檔案', '空檔');
eq([isIgnoredDir('.git'), isIgnoredDir('OBJ'), isIgnoredDir('src')], [true, true, false], '略過的資料夾');
eq([langForPath('a/b.cs'), langForPath('x.csproj'), langForPath('n.txt'), langForPath('q.sql')], ['csharp', 'xml', '', 'sql'], '語言標示');
ok(tokensForSize(3600) > 1000 && tokensForSize(3600) < 1100, '依大小估 token');
eq(folderTreeText(['b.cs', 'a/z.cs', 'a/b.cs']), 'a/b.cs\na/z.cs\nb.cs', '結構排序');
ok(folderTreeText(['1', '2', '3'], 2).includes('另外還有 1 個'), '結構上限');
eq(writableFiles([{ name: 'a.cs', named: true }, { name: 'code-1.cs', named: false }, { name: 'b.cs', named: true, partial: true }, { name: '../x.cs', named: true }]).map(f => f.name), ['a.cs'], '只寫回有檔名且完整的檔案');

// ---------- 自主模式：頁面檢查 ----------
eq([resolveRel('index.html', 'js/app.js'), resolveRel('pages/a.html', '../js/app.js'), resolveRel('js/app.js', './util.js'), resolveRel('a/b/c.js', '/root.js')],
  ['js/app.js', 'js/app.js', 'js/util.js', 'root.js'], '相對路徑');
eq([resolveRel('index.html', 'https://cdn.example/x.js'), resolveRel('index.html', '//cdn/x.js'), resolveRel('index.html', '../out.js'), resolveRel('index.html', 'data:text/plain,x'), resolveRel('index.html', '')],
  [null, null, null, null, null], '外部與跳出資料夾');
eq(resolveRel('index.html', 'app.js?v=2#x'), 'app.js', '去掉查詢字串');
eq(moduleImports("import a from './a.js';\nimport { b, c } from \"./b.js\";\nimport './side.js';\nexport * from './d.js';\nexport { e } from './e.js';\nconst m = await import('./lazy.js');\nimport x from 'pkg';").map(i => i.spec),
  ['./a.js', './b.js', './side.js', './d.js', './e.js', './lazy.js', 'pkg'], '模組的 import');

const files = {
  'index.html': '<!DOCTYPE html><html><head><title>T</title><link rel="stylesheet" href="css/s.css"><link rel="icon" href="x.ico"></head><body><h1>嗨</h1><script src="js/classic.js"></script><script type="module" src="js/app.js"></script><script src="https://cdn.example/lib.js"></script><script>inline();</script></body></html>',
  'css/s.css': 'h1 { color: red }',
  'js/classic.js': 'var x = "</script>";',
  'js/app.js': "import { helper } from './lib/util.js';\nimport './missing.js';\nhelper();",
  'js/lib/util.js': 'export function helper() { return 42; }'
};
const getText = p => Promise.resolve(p in files ? files[p] : null);
const page = await buildCheckPage('index.html', getText, 'tok1', 500);
ok(page.html.indexOf('<head><script>(function(){var T="tok1"') >= 0, '收集錯誤的腳本在 head 最前面');
ok(page.html.includes('<style data-ailocal-src="css/s.css">') && page.html.includes('h1 { color: red }'), '樣式內嵌');
ok(page.html.includes('var x = "<\\/script>";') && page.html.includes('//# sourceURL=js/classic.js'), '傳統腳本內嵌並跳脫結束標籤');
ok(/<script type="module" data-ailocal-src="js\/app\.js" src="data:text\/javascript/.test(page.html), '模組換成 data: 網址');
ok(page.html.includes('<script src="https://cdn.example/lib.js"></script>') && page.html.includes('<script>inline();</script>'), '外部與行內腳本保留');
ok(page.html.includes('<link rel="icon" href="x.ico">'), '不是樣式表的 link 不動');
eq([page.missing, page.external], [['js/missing.js'], ['https://cdn.example/lib.js']], '缺少的檔案與外部網址');
// 包好的模組真的能執行，而且 import 會連到相依的模組
const st = { missing: [] };
const url = await bundleModule('m/main.js', p => Promise.resolve({ 'm/main.js': "import { v } from './dep.js';\nimport { w } from '../other.js';\nexport default v + w;", 'm/dep.js': 'export const v = 40;', 'other.js': 'export const w = 2;' }[p] ?? null), st);
eq((await import(url)).default, 42, '包成 data: 的模組可以執行');
let cyc = '';
try { await bundleModule('a.js', p => Promise.resolve({ 'a.js': "import './b.js';", 'b.js': "import './a.js';" }[p]), { missing: [] }); } catch (e) { cyc = e.message; }
ok(cyc.includes('互相 import'), '循環 import 有明確訊息');
let nf = '';
try { await buildCheckPage('nope.html', getText, 't'); } catch (e) { nf = e.message; }
eq(nf, '找不到 nope.html', '找不到頁面');
ok((await buildCheckPage('frag.html', p => Promise.resolve('<p>片段</p>'), 't2')).html.startsWith('<script>(function(){var T="t2"'), '沒有 head 的片段');
ok(checkHarness('a"b', 100).includes('var T="a\\"b"'), 'token 有跳脫');

eq(checkProblems([{ page: 'index.html', errors: [], missing: [] }]), '', '沒有問題');
eq(checkProblems([{ page: 'index.html', missing: ['js/x.js'], errors: [
  { kind: 'error', message: 'Uncaught ReferenceError: foo is not defined', file: 'js/app.js', line: 3 },
  { kind: 'promise', message: 'boom' }, { kind: 'console', message: 'bad' }, { kind: 'load', message: '載入失敗：a.js' },
  { kind: 'error', message: 'Uncaught SyntaxError: x', file: 'about:srcdoc', line: 12 }] }]),
  '開啟 index.html：\n1. 引用了資料夾裡不存在的檔案：js/x.js\n2. 執行錯誤：Uncaught ReferenceError: foo is not defined（js/app.js 第 3 行）\n3. 未處理的 Promise 錯誤：boom\n4. console.error：bad\n5. 載入失敗：a.js\n6. 執行錯誤：Uncaught SyntaxError: x（第 12 行）', '問題清單');
ok(checkProblems([{ page: 'a.html', errors: [], timedOut: true }]).includes('沒有載入完成'), '逾時');
eq(cleanCheckMessage("The requested module 'data:text/javascript;charset=utf-8,export%20function%20f()%7B%7D%0A%2F%2F%23%20sourceURL%3Djs%2Ftime.js' does not provide an export named 'x'"),
  "The requested module 'js/time.js' does not provide an export named 'x'", '錯誤訊息裡的 data: 網址換回檔名');
eq(unmetExpectations('現在時間 10:30:00', '現在時間, !--'), [], '條件都符合');
eq(unmetExpectations('--', '現在時間，!--\n! undefined'), ['頁面上應該出現「現在時間」，但是沒有', '頁面上不應該出現「--」，但是出現了'], '沒有符合的條件');
eq(unmetExpectations('abc', ''), [], '沒有條件');
ok(checkProblems([{ page: 'i.html', errors: [], unmet: ['頁面上不應該出現「--」，但是出現了'], text: '--' }]).includes('不符合指定的條件：頁面上不應該出現「--」，但是出現了（目前頁面顯示的文字：「--」）'), '條件不符會列入問題');
ok(checkProblems([{ page: 'a.html', errors: [], empty: true }]).includes('空白'), '空白頁');

// ---------- 自主模式：AiLocalSync 的檢查 ----------
const info = { allowRun: true, commands: [{ name: 'run-app', available: true }, { name: 'dotnet-test', available: true }, { name: 'dotnet-build', available: true }, { name: 'npm-test', available: false }],
  page: { available: true }, limits: { maxChecksPerRequest: 10 } };
eq(planSyncChecks(info, '').map(c => c.name), ['dotnet-build', 'dotnet-test', 'run-app'], '先建置再測試，略過不能用的');
eq(planSyncChecks(info, 'http://localhost:5000/').slice(3), [{ type: 'http', url: 'http://localhost:5000/', retrySeconds: 20 }, { type: 'page', url: 'http://localhost:5000/', waitSeconds: 3 }], '有網址時加上回應與頁面檢查');
eq(planSyncChecks(Object.assign({}, info, { allowRun: false }), 'http://localhost:5000/').map(c => c.type), ['http', 'page'], '沒有開放執行時只檢查網址');
eq(planSyncChecks(Object.assign({}, info, { page: { available: false } }), 'http://x/').filter(c => c.type === 'page'), [], '沒有瀏覽器時不做頁面檢查');
eq([planSyncChecks(null, 'http://x/'), planSyncChecks(info, 'localhost:5000').filter(c => c.type !== 'command')], [[], []], '舊版工具或不是網址');
eq(syncCheckProblems([{ type: 'command', name: 'dotnet-build', passed: true }, { type: 'page', name: 'p', passed: true, bodyText: '現在時間 10:00' }], '現在時間'), '', '全部通過');
const sp = syncCheckProblems([
  { type: 'command', name: 'dotnet-build', passed: false, message: '結束代碼 1', output: 'Program.cs(4,40): error CS1002: 必須是 ;' },
  { type: 'command', name: 'dotnet-test', skipped: true },
  { type: 'http', name: 'http://localhost:5000/', passed: false, message: '狀態碼是 500，預期 200', body: 'boom' },
  { type: 'page', name: 'http://localhost:5000/', passed: false, message: '有 1 個例外', bodyText: '--', exceptions: [{ message: 'TypeError: x is null', url: 'http://localhost:5000/js/app.js', line: 5 }], failedRequests: [{ url: 'http://localhost:5000/a.css', status: 404 }] }
], '!--');
ok(sp.includes('執行「dotnet-build」 沒有通過：結束代碼 1') && sp.includes('error CS1002'), '指令的輸出');
ok(sp.includes('狀態碼是 500') && sp.includes('boom'), '網址的回應');
ok(sp.includes('- 執行錯誤：TypeError: x is null（app.js 第 5 行）') && sp.includes('- 載入失敗：http://localhost:5000/a.css（404）'), '頁面的例外與失敗的請求');
ok(sp.includes('不符合指定的條件：頁面上不應該出現「--」') && !sp.includes('dotnet-test'), '通過條件與略過的項目');
ok(syncCheckProblems([{ type: 'http', name: 'u', passed: true, body: 'hello' }], 'world').includes('應該出現「world」'), '沒有頁面檢查時條件套用在回應內容');
ok(syncCheckProblems([{ type: 'command', name: 'b', passed: false, message: 'x', output: 'A'.repeat(9000) + 'END' }]).length < 4000, '輸出只留結尾');
eq(syncCheckSummary([{ name: 'dotnet-build', passed: true, durationMs: 2300 }, { name: 'dotnet-test', passed: false }, { name: 'x', skipped: true }]), '✔ dotnet-build（2.3 秒）、✖ dotnet-test、－ x', '摘要');

// alignToFolder：多寫一層不存在的資料夾時對回已有的檔案
{
  const known = ['Program.cs', 'Calc.csproj', 'js/app.js'];
  const r = alignToFolder([{ name: 'Calc/Program.cs', code: 'a' }, { name: 'js/app.js', code: 'b' }, { name: 'js/new.js', code: 'c' },
    { name: 'lib/util.js', code: 'd' }, { name: 'proj/JS/App.js', code: 'e' }, { name: 'README.md', code: 'f' }], known);
  eq(r.map(f => f.name), ['Program.cs', 'js/app.js', 'js/new.js', 'lib/util.js', 'js/app.js', 'README.md'], 'alignToFolder');
  eq(r[0].code, 'a', 'alignToFolder 保留內容');
}

// 同一則回答貼兩次同一個檔案：下載時兩份都留，寫回以最後一份為準
{
  const twice = extractCodeBlocks('`a.js`\n```js\n1\n```\n`b.js`\n```js\nb\n```\n`a.js`\n```js\n2\n```');
  eq(twice.map(b => b.name), ['a.js', 'b.js', 'a-2.js'], '重複檔名加序號');
  eq(writableFiles(twice).map(f => [f.name, f.code.trim()]), [['b.js', 'b'], ['a.js', '2']], '寫回取最後一份');
  eq(writableFiles(mergeFiles([twice])).map(f => f.name), ['b.js', 'a.js'], '合併後仍記得是同一個檔案');
}

// activityAdvice：有沒有人同時在用別的模型
{
  const A = (model, mine, kind) => ({ model, mine, kind: kind || 'chat', seconds: 3 });
  eq(activityAdvice({ active: [], loaded: [] }, 'a').level, 'idle', '沒人在用');
  eq(activityAdvice(null, 'a').level, 'idle', '沒有資料');
  const same = activityAdvice({ active: [A('a', false)] }, 'a');
  eq([same.level, same.suggest, /排隊/.test(same.text)], ['busy', '', true], '別人用同一個模型：排隊');
  const diff = activityAdvice({ active: [A('big', false)] }, 'a');
  eq([diff.level, diff.suggest, /big/.test(diff.text)], ['conflict', 'big', true], '別人用不同模型：衝突並建議');
  eq(activityAdvice({ active: [A('emb', false, 'embed')] }, 'a').level, 'idle', '向量模型不算');
  eq(activityAdvice({ active: [A('a', true)] }, 'a').level, 'busy', '只有自己在用');
  eq(activityAdvice({ active: [A('a', true), A('b', false)] }).level, 'conflict', '沒指定模型時兩個模型同時運作也算衝突');
  eq(activityAdvice({ active: [A('a', true)], loaded: [{ name: 'a', sizeGB: 22, gpuPercent: 40 }] }, 'a').level, 'conflict', '模型沒有整個放進顯示卡');
  eq(activityAdvice({ active: [], loaded: [{ name: 'a', sizeGB: 22, gpuPercent: 40 }] }, 'a').level, 'idle', '沒人在用時不提醒');
  ok(/暫停/.test(activityAdvice({ paused: true, active: [] }).text), '暫停');
  const q = activityAdvice({ active: [A('big', false), { model: 'a', mine: true, kind: 'chat', state: 'queued', seconds: 7 }] }, 'a');
  eq([q.waiting, q.mine, q.others], [{ model: 'a', seconds: 7 }, [], ['big']], '自己排隊中：不算正在使用');
  eq(activityAdvice({ active: [{ model: 'b', mine: false, kind: 'chat', state: 'queued', seconds: 2 }] }, 'a').level, 'idle', '別人排隊中不算衝突');
  eq(activityAdvice({ active: [A('a', true)] }, 'a').waiting, null, '沒有排隊');
}

// ---------- 代理模式 ----------
{
  const core = await import('../src/LocalAiGateway/wwwroot/chat-core.js');
  const { cleanToolPath, resolveToolPath, folderTree, sliceLines, applyEdit, grepLines, textToolCall, agentNote, trimToolResults } = core;
  eq(cleanToolPath('./src\\app.js'), 'src/app.js', '路徑整理');
  eq(cleanToolPath('../x'), '', '不可以往上層');
  eq(cleanToolPath('C:\\x\\y'), '', '不可以是磁碟機路徑');
  eq(cleanToolPath('"a/b.txt"'), 'a/b.txt', '去掉引號');
  const paths = ['Program.cs', 'src/App.js', 'src/util/a.js', 'test/a.js', 'README.md'];
  eq(resolveToolPath('program.cs', paths), 'Program.cs', '大小寫不同');
  eq(resolveToolPath('Calc/Program.cs', paths), 'Program.cs', '多寫一層資料夾');
  eq(resolveToolPath('App.js', paths), 'src/App.js', '只寫檔名而且唯一');
  eq(resolveToolPath('a.js', paths), '', '同名檔不只一個');
  eq(resolveToolPath('nope.js', paths), '', '不存在');
  const entries = [{ path: 'b.js', size: 10 }, { path: 'a/x.cs', size: 4096 }, { path: 'node_modules/m/i.js', size: 5 }, { path: 'logo.png', size: 99 }];
  const tree = folderTree(entries, '', 10);
  ok(tree.indexOf('a/x.cs（4 KB）') >= 0 && tree.indexOf('b.js（10 B）') >= 0, '清單有路徑與大小：' + tree);
  ok(tree.indexOf('node_modules') < 0, '清單略過套件資料夾');
  ok(tree.indexOf('logo.png') >= 0 && tree.indexOf('不是可讀的文字檔') >= 0, '二進位檔有標示');
  ok(folderTree(entries, 'a', 10).split('\n').length === 1, '只列子資料夾');
  ok(folderTree(entries, 'zzz', 10).indexOf('沒有') >= 0, '子資料夾不存在');
  ok(folderTree(entries, '', 1).indexOf('還有 2 個') >= 0, '超過上限有註明');
  const body = ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n');
  eq(sliceLines(body, 1, 1000).more, false, '整份放得下');
  const part = sliceLines(body, 2, 7);
  eq([part.text, part.from, part.to, part.total, part.more], ['l2\nl3', 2, 3, 5, true], '只取一段');
  eq(sliceLines(body, 99, 100).from, 5, '起始行超過時停在最後一行');
  eq(applyEdit('a\nb\nc', 'b', 'B'), { ok: true, text: 'a\nB\nc' }, '替換一處');
  eq(applyEdit('a\r\nb\r\nc', 'a\nb', 'x\ny').text, 'x\r\ny\r\nc', 'CRLF 檔案用 LF 的 old_text');
  ok(!applyEdit('a b a', 'a', 'x').ok, '出現兩次不改');
  ok(!applyEdit('abc', 'zzz', 'x').ok, '找不到不改');
  ok(!applyEdit('abc', '  ', 'x').ok, 'old_text 空白不改');
  eq(applyEdit('if (x) {  \n  y();\n}', 'if (x) {\n  y();', 'if (z) {\n  y();').text, 'if (z) {\n  y();\n}', '行尾空白不同也對得上');
  eq(grepLines('a.js', 'foo\nBar foo\nbaz', 'FOO', 5), ['a.js:1: foo', 'a.js:2: Bar foo'], '搜尋不分大小寫');
  eq(grepLines('a.js', 'x\nx\nx', 'x', 2).length, 2, '搜尋有上限');
  const names = ['read_file', 'write_file'];
  eq(textToolCall('{"name":"read_file","arguments":{"path":"a.js"}}', names), [{ function: { name: 'read_file', arguments: { path: 'a.js' } } }], '內文 JSON 的工具呼叫');
  eq(textToolCall('```json\n{"name":"read_file","arguments":{"path":"a.js"}}\n```', names).length, 1, '包在圍欄裡');
  eq(textToolCall('{"name":"write_file","arguments":"{\\"path\\":\\"a\\",\\"content\\":\\"{}\\"}"}', names)[0].function.arguments.content, '{}', '參數是字串');
  eq(textToolCall('說明：{"name":"read_file","arguments":{}}', names), [], '有其他文字時不算');
  eq(textToolCall('{"name":"rm","arguments":{}}', names), [], '不認識的工具不算');
  eq(textToolCall('{"a":1}', names), [], '不是工具呼叫');
  const note = agentNote([{ type: 'tool', kind: 'read', path: 'a.js' }, { type: 'tool', kind: 'read', path: 'a.js' }, { type: 'tool', kind: 'write', path: 'b.js' }, { type: 'tool', kind: 'write', path: 'c.js', error: 'x' }, { type: 'search', query: 'q' }]);
  ok(note.indexOf('讀了 a.js；') >= 0 && note.indexOf('修改或建立了 b.js') >= 0 && note.indexOf('c.js') < 0, '代理摘要：' + note);
  eq(agentNote([{ type: 'search', query: 'q' }]), '', '沒有檔案操作就沒有摘要');
  const big = 'x'.repeat(4000);
  const msgs = [{ role: 'system', content: 's' }, { role: 'tool', content: big }, { role: 'tool', content: big }, { role: 'tool', content: big }];
  eq(trimToolResults(msgs, 1500, 1), 2, '省略最早的工具結果');
  ok(msgs[1].elided && msgs[2].elided && msgs[3].content === big, '最後一則不動');
  eq(trimToolResults(msgs, 1500, 1), 0, '已省略的不重複算');
  ok(core.claimsFileChange('好的！我在專案根目錄下建立了一個新的測試 TXT 檔案'), '聲稱建立了檔案');
  ok(core.claimsFileChange('已將 a.js 修改完成'), '聲稱修改了檔案');
  ok(!core.claimsFileChange('你可以這樣寫：'), '只是舉例不算');
  ok(core.heavyModelNote('big', 21, 12282).indexOf('21 GB') > 0, '比顯示卡大的模型有提醒');
  eq(core.heavyModelNote('small', 6.4, 12282), '', '放得下的模型沒有提醒');
  eq(core.heavyModelNote('x', 21, 0), '', '沒有顯示卡資料時不提醒');
  eq(core.heavyModelNote('x', undefined, 12282), '', '不知道模型大小時不提醒');
  const cat = { models: [{ name: 'a', chatNumCtx: 65536, chatMaxNumCtx: 131072 }, { name: 'b' }], agentVariants: [{ name: 'b-agent', numCtx: 65536, fallbackNumCtx: 32768 }] };
  eq(core.modelContext(cat, 'a'), { base: 65536, max: 131072, send: true }, '目錄有設定的模型');
  eq(core.modelContext(cat, 'a:latest').send, true, ':latest 也算同一個');
  eq(core.modelContext(cat, 'b'), { base: 16384, max: 32768, send: false }, '沒設定的模型用預設，可以加大到 32K');
  eq(core.modelContext(cat, 'b', 8192).base, 8192, '已載入時用實際長度');
  eq(core.modelContext(cat, 'b-agent'), { base: 32768, max: 32768, send: false }, 'Agent 版本用自己的長度');
  eq(core.modelContext(null, 'zzz').base, 16384, '沒有目錄');
  eq(core.pickContext(16384, 65536, 20000), 32768, '不夠時加倍');
  eq(core.pickContext(16384, 65536, 500000), 65536, '不超過上限');
  eq(core.pickContext(16384, 65536, 100), 16384, '夠用就不變');
  eq(core.pickContext(16384, 40000, 39000), 40000, '最後一級是上限');
  eq(core.activityAdvice({ active: [{ model: 'qwen3.5:9b', kind: 'chat', mine: false, state: 'running', background: true }] }, 'gemma4:12b-it-qat').text, '', '背景工作不算有人在用');
  eq(core.compactCut([100, 100, 100, 100], 1000), 0, '用量不到八成不濃縮');
  eq(core.compactCut([900, 900], 1000), 0, '訊息太少不濃縮');
  eq(core.compactCut([300, 300, 300, 100, 100, 100], 1000), 3, '保留最近約三成五');
  eq(core.compactCut([300, 300, 300, 900], 1000), 3, '最後一則很大也保留');
  eq(core.compactCut([900, 50, 50, 50], 1000), 0, '只能濃縮一則時不做');
  const bigMsg = n => ({ role: "user", content: "x".repeat(n) });
  eq(core.summaryChunks([bigMsg(100), bigMsg(100)], 1000).length, 1, '放得下就一批');
  eq(core.summaryChunks([bigMsg(600), bigMsg(600), bigMsg(600)], 1000).map(c => c.length).join(','), '1,1,1', '放不下就分批');
  eq(core.summaryChunks([bigMsg(300), bigMsg(300), bigMsg(600)], 1000).map(c => c.length).join(','), '2,1', '依大小分批、順序不變');
  eq(core.summaryChunks([bigMsg(50000)], 1000).length, 1, '單則很大也自己一批');
  eq(core.summaryChunks([], 1000).length, 0, '沒有訊息就沒有批次');
  const req = core.summaryRequest([{ role: 'user', content: '問題' }, { role: 'assistant', content: 'x'.repeat(9000) }], '舊摘要', 100000);
  ok(req.indexOf('舊摘要') > 0 && req.indexOf('【使用者】\n問題') > 0 && req.indexOf('中間省略') > 0 && req.length < 7500, '摘要請求：合併舊摘要、長訊息只留頭尾');
  ok(core.summaryRequest([{ role: 'user', content: 'a'.repeat(500) }, { role: 'user', content: 'tail' }], '', 100).indexOf('更早的內容省略') > 0, '摘要請求超過上限時去掉最前面');
  eq([core.replyReserve(16384), core.replyReserve(16384, true), core.replyReserve(131072, true), core.replyReserve(4096, true)], [6554, 9830, 24000, 4000], '思考時多留空間');
}

// ---------- 需要伺服器與資料庫的專案：技術選擇的指引 ----------
{
  const { stackAdvice, versionAtLeast, serverErrorNote, compiledProjectNote } = await import('../src/LocalAiGateway/wwwroot/chat-core.js');
  ok(serverErrorNote("TypeError: Cannot destructure property 'name' of 'req.body' as it is undefined.\n    at server.js:26:11").includes('req.body'), '伺服器錯誤：例外');
  ok(serverErrorNote('Traceback (most recent call last):\n  File "app.py", line 3').includes('app.py'), '伺服器錯誤：Python');
  ok(serverErrorNote('127.0.0.1 - - [30/Dec/2026 10:00:00] "GET /x HTTP/1.1" 404 -') === '' && serverErrorNote('') === '' && serverErrorNote(null) === '', '伺服器錯誤：一般的請求紀錄不算');
  ok(versionAtLeast('22.13.0', '22.13.0') && versionAtLeast('24.1', '22.13.0') && !versionAtLeast('22.9.0', '22.13.0') && !versionAtLeast('', '1'), '版本比較');
  eq(stackAdvice(null), '', '工具沒有回報環境時不加指引');
  const none = stackAdvice({ canInstallNode: true, runtimes: { node: { available: false }, python: { available: false }, dotnet: { available: false } } });
  ok(none.indexOf('自動下載免安裝版') > 0 && none.indexOf('node:sqlite') > 0 && none.indexOf('PORT') > 0, '什麼都沒裝：用 Node.js，會自動下載');
  const py = stackAdvice({ canInstallNode: true, runtimes: { node: { available: false }, python: { available: true, version: '3.12.4' }, dotnet: { available: false } } });
  ok(py.indexOf('已經有：Python 3.12.4') > 0 && py.indexOf('app.py') > 0 && py.indexOf('指定 Node.js 也可以') > 0, '只有 Python：列出版本，也可以用 Node.js');
  ok(none.indexOf('不要用需要編譯的語言') > 0 && none.indexOf('ASP.NET') < 0, '新專案不用要編譯的語言');
  const onlyNet = stackAdvice({ canInstallNode: true, runtimes: { node: { available: false }, python: { available: false }, dotnet: { available: true, version: '8.0.404' } } });
  ok(onlyNet.indexOf('.NET SDK 8.0.404') > 0 && onlyNet.indexOf('用 Node.js，啟動時會自動下載') > 0, '只有 .NET：新專案還是用 Node.js');
  ok(compiledProjectNote(['Calc/Calc.csproj', 'Calc/Program.cs']).indexOf('C#') > 0 && compiledProjectNote(['Calc/Calc.csproj']).indexOf('不要改檔案') > 0, '編譯式專案：以說明邏輯為主');
  ok(compiledProjectNote(['pom.xml', 'src/main/java/App.java']).indexOf('Java') > 0 && compiledProjectNote(['go.mod', 'main.go']).indexOf('Go') > 0, '編譯式專案：Java、Go');
  eq(compiledProjectNote(['server.js', 'package.json', 'public/index.html', 'app.py']), '', 'Node.js、Python、網頁不算編譯式專案');
  eq(compiledProjectNote(['node_modules/x/binding.vcxproj', 'server.js']), '', '套件資料夾裡的專案檔不算');
  eq(compiledProjectNote([]), '', '空資料夾');
  const old = stackAdvice({ canInstallNode: true, runtimes: { node: { available: true, version: '20.11.1' }, python: { available: false }, dotnet: { available: true, version: '8.0.404' } } });
  ok(old.indexOf('data.json') > 0 && old.indexOf('DatabaseSync') < 0 && old.indexOf('.NET SDK 8.0.404') > 0, '舊版 Node.js 沒有內建 SQLite：改用 JSON 檔');
  ok(stackAdvice({ canInstallNode: false, runtimes: {} }).indexOf('先請使用者安裝') > 0, '不能自動下載時請使用者安裝');
}

console.log(failed ? failed + ' FAILED' : 'ALL PASSED');
process.exit(failed ? 1 : 0);
