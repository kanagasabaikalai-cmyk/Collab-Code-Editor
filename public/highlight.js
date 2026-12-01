/** Tiny regex-based tokenizer. Returns [{s, e, cls}] segments sorted by position (gaps are plain text). */
(function () {
  const DQ_SQ = `"(?:\\\\.|[^"\\\\\\n])*"?|'(?:\\\\.|[^'\\\\\\n])*'?`;
  const C_COMMENT = `//[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)`;
  const NUMBER = `\\b\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b`;
  const kw = (words) => `\\b(?:${words.split(" ").join("|")})\\b`;

  const LANGS = {
    javascript: [["c", C_COMMENT], ["s", `${DQ_SQ}|\`(?:\\\\.|[^\`\\\\])*\`?`], ["n", NUMBER],
      ["k", kw("const let var function return if else for while do switch case break continue new class extends import from export default async await try catch finally throw typeof instanceof this null undefined true false of in void delete yield static super")]],
    python: [["c", `#[^\\n]*`], ["s", `"""[\\s\\S]*?(?:"""|$)|'''[\\s\\S]*?(?:'''|$)|${DQ_SQ}`], ["n", NUMBER],
      ["k", kw("def class return if elif else for while in not and or is import from as with try except finally raise pass break continue lambda yield None True False global nonlocal async await del assert")]],
    java: [["c", C_COMMENT], ["s", DQ_SQ], ["n", NUMBER],
      ["k", kw("public private protected static final class interface extends implements new return if else for while do switch case break continue try catch finally throw throws void int long double float boolean char byte short String null true false this super import package abstract enum instanceof")]],
    c: [["c", C_COMMENT], ["s", DQ_SQ], ["n", NUMBER], ["k", `#\\s*\\w+|${kw("int long double float char void short unsigned signed const static struct union enum typedef return if else for while do switch case break continue sizeof NULL goto")}`]],
    cpp: [["c", C_COMMENT], ["s", DQ_SQ], ["n", NUMBER], ["k", `#\\s*\\w+|${kw("int long double float char bool void short unsigned signed const static struct class public private protected namespace using template typename return if else for while do switch case break continue new delete nullptr true false auto virtual override this try catch throw std")}`]],
    html: [["c", `<!--[\\s\\S]*?(?:-->|$)`], ["k", `</?[a-zA-Z][\\w-]*|/?>`], ["s", DQ_SQ]],
    css: [["c", `/\\*[\\s\\S]*?(?:\\*/|$)`], ["s", DQ_SQ], ["n", `#[0-9a-fA-F]{3,8}\\b|\\b\\d+(?:\\.\\d+)?(?:px|em|rem|%|vh|vw|s|ms)?\\b`], ["k", `@[\\w-]+|[\\w-]+(?=\\s*:)`]],
    json: [["s", DQ_SQ], ["n", `-?\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b`], ["k", kw("true false null")]],
  };

  const cache = {};
  function compile(lang) {
    if (cache[lang]) return cache[lang];
    const rules = LANGS[lang];
    if (!rules) return null;
    return (cache[lang] = {
      classes: rules.map((r) => r[0]),
      re: new RegExp(rules.map((r) => `(${r[1]})`).join("|"), "g"),
    });
  }

  window.tokenize = function (text, lang) {
    const compiled = compile(lang);
    if (!compiled || text.length > 200000) return [];
    const out = [];
    for (const m of text.matchAll(compiled.re)) {
      if (m[0].length === 0) continue;
      let idx = 1;
      while (m[idx] === undefined) idx++;
      out.push({ s: m.index, e: m.index + m[0].length, cls: compiled.classes[idx - 1] });
    }
    return out;
  };
})();
