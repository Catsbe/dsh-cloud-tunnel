// 卡 T10 验收：设置面板「保存陷阱」修复——配置脚本不再显示过期缓存，新增「仅保存」按钮。
// 仓库保持零依赖，这里只对 client.js 源码做结构性检查；
// 真实渲染行为（jsdom + React 点击流程、新旧版对照）在仓库外实测，见交付报告。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CLIENT_PATH = fileURLToPath(new URL("../client.js", import.meta.url));
const src = readFileSync(CLIENT_PATH, "utf8");

const SCRIPT_API = '"/api/cloud-tunnel/server-script"';

// 从 openIdx 处的开括号起找到配对的闭括号下标；跳过字符串与注释里的括号。
function matchBracket(text, openIdx, open, close) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      for (i++; i < text.length && text[i] !== ch; i++) {
        if (text[i] === "\\") i++;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i = text.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
      if (i <= 0) break;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close && --depth === 0) return i;
  }
  throw new Error(`找不到与下标 ${openIdx} 处 ${open} 配对的 ${close}`);
}

// 取 `function name(...) { ... }` 的函数体（含花括号）；不存在返回 null。
function functionBody(name) {
  const escaped = name.replace(/\$/g, "\\$");
  const at = src.search(new RegExp(`function ${escaped}\\s*\\(`));
  if (at < 0) return null;
  const open = src.indexOf("{", at);
  return src.slice(open, matchBracket(src, open, "{", "}") + 1);
}

// 把代码里调用到的、本文件定义过的函数体递归展开（最多 3 层），
// 便于检查「直接做，或交给辅助函数做」两种写法。
function withCalledFunctions(code, depth = 3, seen = new Set()) {
  const parts = [code];
  if (depth <= 0) return code;
  for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    const body = functionBody(m[1]);
    if (body) parts.push(withCalledFunctions(body, depth - 1, seen));
  }
  return parts.join("\n");
}

// 列出所有 React.createElement("button", {props}, label) 的 props 源码与 label 源码。
function findButtons() {
  const out = [];
  const marker = 'React.createElement("button",';
  for (let at = src.indexOf(marker); at >= 0; at = src.indexOf(marker, at + 1)) {
    const callOpen = src.indexOf("(", at);
    const callClose = matchBracket(src, callOpen, "(", ")");
    const propsOpen = src.indexOf("{", callOpen);
    const propsClose = matchBracket(src, propsOpen, "{", "}");
    out.push({
      props: src.slice(propsOpen, propsClose + 1),
      label: src.slice(propsClose + 1, callClose).replace(/^\s*,\s*/, "").trim()
    });
  }
  return out;
}

function styleOf(props) {
  const at = props.search(/style:\s*\{/);
  if (at < 0) return null;
  const open = props.indexOf("{", at);
  return props.slice(open, matchBracket(props, open, "{", "}") + 1).replace(/\s+/g, " ");
}

test("loadScript：展开时点击=收起；未展开时每次都重新获取，不再「有缓存就只切换显示」", () => {
  const body = functionBody("loadScript");
  assert.ok(body, "client.js 里找不到 loadScript");
  assert.ok(!/\bserverScript\b/.test(body),
    "loadScript 不得再读 serverScript 缓存来决定是否请求（旧逻辑：有缓存就只切换显示，永远不刷新）");
  const ifAt = body.search(/if\s*\(\s*showScript\s*\)\s*\{/);
  assert.ok(ifAt >= 0, "loadScript 应以 showScript 判断：抽屉已展开时点击 = 收起");
  const ifOpen = body.indexOf("{", ifAt);
  const ifClose = matchBracket(body, ifOpen, "{", "}");
  const collapseBranch = body.slice(ifOpen, ifClose + 1);
  assert.match(collapseBranch, /setShowScript\(false\)/, "展开状态下点击应收起抽屉");
  assert.match(collapseBranch, /return\b/, "收起分支应直接返回，不再请求");
  assert.ok(!collapseBranch.includes(SCRIPT_API), "收起分支不应发请求");
  const openPath = body.slice(ifClose + 1);
  assert.ok(withCalledFunctions(openPath).includes(SCRIPT_API),
    "未展开时点击必须（直接或经辅助函数）重新请求 /api/cloud-tunnel/server-script");
});

test("保存成功后作废脚本缓存：用 ref 判断抽屉是否开着，开着就重新获取、否则清空", () => {
  const body = functionBody("handleSave");
  assert.ok(body, "client.js 里找不到 handleSave");
  assert.ok(!/\bshowScript\b/.test(body),
    "handleSave 不得直接读 showScript 状态：.then 回调执行时闭包里的值可能已过期");
  const fetchAt = body.indexOf('fetch("/api/cloud-tunnel/config"');
  assert.ok(fetchAt >= 0, "handleSave 应 POST /api/cloud-tunnel/config");
  const catchAt = body.indexOf(".catch(", fetchAt);
  assert.ok(catchAt > fetchAt, "handleSave 的请求链应有 .catch");
  const successPath = body.slice(fetchAt, catchAt);
  const expanded = withCalledFunctions(successPath);
  assert.match(expanded, /setServerScript\(""\)/, "保存成功后必须清空旧脚本缓存");
  assert.match(expanded, /if\s*\(\s*[\w$]+\.current\s*\)/, "是否重新获取应读 ref（当下真实状态），而不是闭包里的 showScript");
  assert.ok(expanded.includes(SCRIPT_API), "抽屉开着时保存成功后应重新请求脚本");
});

test("脚本请求带序号：晚到的旧结果被丢弃，获取失败不保留旧脚本", () => {
  const all = [...src.matchAll(/function ([A-Za-z_$][\w$]*)\s*\(/g)]
    .map((m) => ({ name: m[1], body: functionBody(m[1]) }))
    .filter((f) => f.body && f.body.includes(SCRIPT_API));
  // 外层组件（CloudTunnelModal）的函数体自然也包含该 URL，只取最内层真正发请求的函数
  const fetchers = all.filter((f) => !all.some((g) => g !== f && f.body.includes(`function ${g.name}(`)));
  assert.equal(fetchers.length, 1, `应只有一个函数负责请求服务端脚本，实际: ${fetchers.map((f) => f.name).join(", ")}`);
  const body = fetchers[0].body;
  const guards = body.match(/if\s*\(\s*[\w$]+\s*!==\s*[\w$]+\.current\s*\)\s*return/g) || [];
  assert.ok(guards.length >= 2, "成功与失败回调都应先比对请求序号，过期结果直接丢弃");
  const catchAt = body.indexOf(".catch(");
  assert.ok(catchAt > 0, "脚本请求应处理失败");
  const onError = body.slice(catchAt);
  assert.match(onError, /setServerScript\(""\)/, "获取失败应清空脚本，不能把可能过期的旧脚本留给用户复制");
  assert.match(onError, /setShowScript\(false\)/, "获取失败应收起抽屉");
});

test("新增「仅保存」按钮：无参调用 handleSave（沿用当前开关）、禁用于保存中、样式与「重连」一致", () => {
  const buttons = findButtons();
  const idxSaveConnect = buttons.findIndex((b) => b.label.includes('"保存并连接"'));
  const idxSaveOnly = buttons.findIndex((b) => b.label === '"仅保存"');
  const idxReconn = buttons.findIndex((b) => /key:\s*"reconn"/.test(b.props));
  assert.ok(idxSaveConnect >= 0, "「保存并连接」按钮应保留");
  assert.ok(idxSaveOnly >= 0, "找不到「仅保存」按钮");
  assert.ok(idxReconn >= 0, "找不到「重连」按钮");
  assert.equal(idxSaveOnly, idxSaveConnect + 1, "「仅保存」应紧挨在「保存并连接」旁边");

  assert.match(buttons[idxSaveConnect].props, /onClick:\s*\(\)\s*=>\s*handleSave\(\{\s*enabled:\s*true\s*\}\)/,
    "「保存并连接」仍应以 enabled:true 保存");
  const saveOnly = buttons[idxSaveOnly].props;
  assert.match(saveOnly, /onClick:\s*\(\)\s*=>\s*handleSave\(\s*\)/,
    "「仅保存」应无参调用 handleSave()（不能直接传 onClick: handleSave，否则事件对象会被当成 override）");
  assert.ok(!/enabled/.test(saveOnly), "「仅保存」不得覆盖 enabled，要沿用当前开关");
  assert.match(saveOnly, /disabled:\s*saving\b/, "「仅保存」应在保存中禁用");
  assert.ok(saveOnly.includes('title: "保存配置，不改变隧道连接开关'), "「仅保存」缺少说明 title");
  assert.equal(styleOf(saveOnly), styleOf(buttons[idxReconn].props), "「仅保存」样式应与「重连」一致");
});

test("handleSave 只在要开启隧道时才强制填写服务器，「仅保存」在未开启时不被拦", () => {
  const body = functionBody("handleSave");
  assert.match(body, /var currentEnabled = Boolean\(data && data\.config && data\.config\.enabled\)/,
    "无 override 时应沿用当前已保存的 enabled");
  assert.match(body, /Object\.assign\(\{\}, form, \{ enabled: currentEnabled \}, overrideFields \|\| \{\}\)/,
    "合并顺序应为：表单 → 当前 enabled → override");
  assert.match(body, /if\s*\(\s*merged\.enabled\s*&&\s*\(!merged\.serverHost/,
    "服务器必填校验只应在 merged.enabled 为真时生效");
});

test("脚本抽屉提示：脚本按已保存配置生成，改了地址或端口先保存", () => {
  assert.ok(src.includes("脚本按已保存的配置生成；改了地址或端口请先点「仅保存」或「保存并连接」"),
    "脚本抽屉缺少「按已保存配置生成」的提示");
});
