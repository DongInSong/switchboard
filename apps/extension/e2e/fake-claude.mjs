// E2E용 가짜 Claude Code 세션. 격리된 tmux 서버의 pane에서 돈다.
// - 화면: 맨 아래 두 가로선 사이에 `❯` 입력칸 (실제 Claude Code와 같은 모양)
// - bracketed paste를 켜고, 붙여넣기 안의 줄바꿈은 입력으로, 밖의 Enter는 제출로 처리
// - 제출하면: 로그 파일에 기록, 대화 기록(JSONL)에 user/assistant 줄, agents 파일 status busy → idle
// - 작업 중에 제출하면 Claude Code처럼 대기열에 올리고(입력칸은 흐린 안내 문구), 턴이 끝나기 전에 그 턴에 합친다
//   (대화 기록에 attachment queued_command 줄, 실측 2.1.318 형식)
// - control 파일 {"dialog":true} 이면 권한 확인 대화상자를 띄우고 status를 waiting으로, {"turnMs":6000}이면 한 턴의 길이,
//   {"shell":true}이면 턴이 끝난 뒤 status를 "shell"로(백그라운드 셸만 도는 중, 실측 2.1.358)
// 사용: node fake-claude.mjs agents=... claudeDir=... cwd=... log=... control=...
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, watchFile, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]));
const { agents, claudeDir, cwd, log, control } = args;
const name = args.name ?? "fake-e2e";
const sessionId = "e2e00000-0000-4000-8000-000000000001";
const startedAt = Date.now();
const transcript = join(claudeDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
mkdirSync(dirname(transcript), { recursive: true });
mkdirSync(join(claudeDir, "sessions"), { recursive: true });

let status = "idle";
/** Linux: /proc/self/stat 22번째 필드(Claude Code가 남기는 procStart와 같은 형식). 다른 OS는 생략. */
function procStart() {
  try {
    const s = readFileSync("/proc/self/stat", "utf8");
    return { procStart: s.slice(s.lastIndexOf(")") + 2).trim().split(/\s+/)[19] };
  } catch {
    return {};
  }
}
let dialog = false;
let shell = false;
let turnMs = 2000;
/** 턴이 돌지 않을 때의 상태. */
const restStatus = () => (dialog ? "waiting" : shell ? "shell" : "idle");
/** 작업 중에 제출된 입력(Claude Code 대기열). */
const queue = [];
let input = "";
let inPaste = false;
let buf = "";
const history = [];

function publish() {
  const entry = { pid: process.pid, cwd, kind: "interactive", startedAt, sessionId, name, status };
  if (status === "waiting") entry.waitingFor = "permission prompt";
  // 다른 가짜 세션(fake-vscode)과 같은 파일을 쓰므로 내 줄만 갈아 끼우고 원자적으로 쓴다
  let list = [];
  try {
    list = JSON.parse(readFileSync(agents, "utf8")).filter((a) => a.pid !== process.pid);
  } catch {}
  writeFileSync(`${agents}.${process.pid}.tmp`, JSON.stringify([entry, ...list]));
  renameSync(`${agents}.${process.pid}.tmp`, agents);
  // Claude Code처럼 세션 레지스트리 파일을 남긴다(데몬은 평소 이 파일을 읽는다)
  writeFileSync(join(claudeDir, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, kind: "interactive", entrypoint: "cli", cwd, sessionId, name, status, startedAt, updatedAt: Date.now(), ...procStart() }));
}

function render() {
  const out = ["fake-claude e2e", ""];
  for (const h of history.slice(-10)) out.push(h);
  out.push("");
  if (dialog) {
    out.push(" Do you want to make this edit?", " ❯ 1. Yes", "   2. No");
  } else {
    const rule = "─".repeat(80);
    for (const q of queue) out.push(`❯ ${q.split("\n")[0]}`);
    const [first = "", ...rest] = input.split("\n");
    // 대기열이 있고 입력칸이 비면 흐린 안내 문구(실측 화면과 같은 SGR 2)
    const head = !input && queue.length ? "\x1b[2mPress up to edit queued messages\x1b[0m" : first;
    out.push(rule, `❯ ${head}`, ...rest.map((l) => `  ${l}`), rule, `  status ${status}`);
  }
  process.stdout.write(`\x1b[H\x1b[2J${out.join("\r\n")}`);
}

const line = (o) => appendFileSync(transcript, `${JSON.stringify({ ...o, sessionId, timestamp: new Date().toISOString() })}\n`);

function submit() {
  if (dialog || !input.trim()) return;
  const text = input;
  input = "";
  if (status === "busy") {
    appendFileSync(log, `${JSON.stringify({ at: Date.now(), text, queued: true })}\n`);
    line({ type: "queue-operation", operation: "enqueue", content: text });
    queue.push(text);
    return;
  }
  appendFileSync(log, `${JSON.stringify({ at: Date.now(), text })}\n`);
  history.push(`❯ ${text.split("\n")[0]}`);
  line({ type: "user", message: { role: "user", content: text }, origin: { kind: "human" } });
  status = "busy";
  publish();
  render();
  setTimeout(() => {
    // 완료 로그가 전체 답변(마크다운 표 포함)을 그대로 보여 주는지 보려고 표와 마지막 줄을 붙인다
    const head = `Received ${text.length} chars.`;
    const reply = [
      "Kept the dropdown inside the viewport: it flips above the avatar when there isn't room below.",
      "",
      "| File | Change |",
      "| --- | --- |",
      "| src/AvatarMenu.tsx | flip + shift with floating-ui |",
      "| src/style.css | max-height: calc(100vh - 64px) |",
      "",
      "Reload the page to check.",
    ].join("\n");
    // 대기열 입력은 턴이 끝나기 전에 이 턴에 합친다(도구 결과 뒤에 들어가는 것과 같은 자리)
    const absorbed = queue.splice(0);
    for (const q of absorbed) {
      history.push(`❯ ${q.split("\n")[0]}`);
      line({ type: "attachment", attachment: { type: "queued_command", prompt: q, commandMode: "prompt", origin: { kind: "human" } } });
    }
    const final = absorbed.length ? `${reply}\n\nAlso handled ${absorbed.length} queued message(s).` : reply;
    history.push(`● ${head}`);
    line({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: final }], stop_reason: "end_turn" }, effort: "xhigh" });
    status = restStatus();
    publish();
    render();
  }, turnMs);
}

const PASTE_ON = "\x1b[200~";
const PASTE_OFF = "\x1b[201~";

process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdout.write("\x1b[?2004h");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.length) {
    if (buf.startsWith(PASTE_ON)) {
      inPaste = true;
      buf = buf.slice(PASTE_ON.length);
      continue;
    }
    if (buf.startsWith(PASTE_OFF)) {
      inPaste = false;
      buf = buf.slice(PASTE_OFF.length);
      continue;
    }
    // 이스케이프 시퀀스가 잘려 들어왔으면 다음 조각을 기다린다
    if (buf[0] === "\x1b" && buf.length < PASTE_ON.length && (PASTE_ON.startsWith(buf) || PASTE_OFF.startsWith(buf))) break;
    const ch = buf[0];
    buf = buf.slice(1);
    if (inPaste) {
      input += ch === "\r" ? "\n" : ch;
      continue;
    }
    if (ch === "\r") submit();
    else if (ch === "\x03") process.exit(0);
    else if (ch === "\x15") input = "";
    else if (ch === "\x7f") input = input.slice(0, -1);
    else if (ch >= " ") input += ch;
  }
  render();
});

if (control) {
  watchFile(control, { interval: 150 }, () => {
    try {
      const c = existsSync(control) ? JSON.parse(readFileSync(control, "utf8")) : {};
      dialog = Boolean(c.dialog);
      shell = Boolean(c.shell);
      turnMs = Number(c.turnMs) || 2000;
      if (status !== "busy") status = restStatus();
      publish();
      render();
    } catch {
      /* 쓰는 중 */
    }
  });
}

publish();
render();
