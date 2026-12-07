// Monaco 本地加载（不走 CDN，内网也能用），只用基础编辑器 worker 即可做只读查看
import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";

self.MonacoEnvironment = { getWorker: () => new EditorWorker() };
loader.config({ monaco });

monaco.editor.defineTheme("workbench", {
  base: "vs",
  inherit: true,
  rules: [],
  colors: {
    "editor.background": "#ffffff",
    "editor.lineHighlightBackground": "#fdf3ef",
    "editorLineNumber.foreground": "#b8b6b0",
    "editorLineNumber.activeForeground": "#e4572e",
  },
});

const EXT_LANG: Record<string, string> = {
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  py: "python",
  js: "javascript",
  ts: "typescript",
  tsx: "typescript",
  json: "json",
  md: "markdown",
  xml: "xml",
  eds: "ini",
  dcf: "ini",
  xdd: "xml",
  svd: "xml",
  ini: "ini",
  cfg: "ini",
  yaml: "yaml",
  yml: "yaml",
  sh: "shell",
  bat: "bat",
  cmd: "bat",
  ps1: "powershell",
  html: "html",
  css: "css",
  m: "objective-c", // MATLAB 脚本没有内置高亮，借用相近的
  rs: "rust",
  go: "go",
};

export function languageOf(path: string): string {
  const name = path.split("/").pop() ?? "";
  if (name === "CMakeLists.txt" || name.endsWith(".cmake")) return "plaintext";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return EXT_LANG[ext] ?? "plaintext";
}
