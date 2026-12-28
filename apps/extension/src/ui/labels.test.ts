import type { Session } from "@switchboard/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import { setLang } from "../i18n.ts";
import { dispatchLabel, elapsed, lastPromptLine, modelName, modeLabel, orderedSessions, primaryLabel, relativeTime, sessionMeta, sessionTitle, sourceShort, statusOf, waitNote } from "./labels.ts";

const s = (over: Partial<Session>): Session => ({ key: "k", name: "n", kind: "interactive", cwd: "/a", startedAt: 0, dispatchable: true, recentPrompts: [], recentFiles: [], ...over });

beforeAll(() => setLang("ko"));

describe("labels", () => {
  it("상태 문구와 기본 버튼", () => {
    expect(statusOf(s({ status: "idle" }))).toEqual({ label: "유휴", tone: "idle" });
    expect(statusOf(s({ status: "waiting" })).label).toBe("대기");
    expect(statusOf(s({ dispatchable: false, status: "idle" })).label).toBe("보기 전용");
    expect(primaryLabel(s({ status: "idle" }))).toBe("보내기");
    expect(primaryLabel(s({ status: "busy" }))).toBe("예약");
    expect(primaryLabel(undefined)).toBe("보내기");
  });

  it("즉시 전달: 작업 중이어도 보내기, 응답 대기(권한 확인)는 여전히 예약, VS Code는 복사", () => {
    expect(primaryLabel(s({ status: "busy" }), "now")).toBe("보내기");
    expect(primaryLabel(s({ status: "waiting" }), "now")).toBe("예약");
    expect(primaryLabel(s({}), "now")).toBe("보내기"); // 처음 보는 상태값
    expect(primaryLabel(s({ status: "busy", delivery: "vscode" }), "now")).toBe("복사");
    expect(modeLabel("wait-idle", "alt+m").label).toBe("완료 후");
    expect(modeLabel("now", "alt+m")).toMatchObject({ label: "즉시 전달" });
    expect(modeLabel("now", "alt+m").title).toContain("alt+m");
  });

  it("보낼 수 있는 세션을 먼저, 원래 순서 유지", () => {
    const list = orderedSessions({ takenAt: 0, tmuxRunning: true, warnings: [], sessions: [s({ key: "a", dispatchable: false }), s({ key: "b" }), s({ key: "c" })] });
    expect(list.map((x) => x.key)).toEqual(["b", "c", "a"]);
  });

  it("전달 상태 문구: 기다릴 이유가 있을 때만 예약", () => {
    const d = { id: 1, requestId: 1, sessionKey: "k", sessionName: "n", paneId: null, mode: "wait-idle" as const, marker: "m", createdAt: 0, deliveredAt: null, finishedAt: null, error: null, summary: null };
    expect(dispatchLabel({ ...d, state: "queued", waitReason: null }).label).toBe("전달");
    expect(dispatchLabel({ ...d, state: "queued", waitReason: "busy" }).label).toBe("예약");
    expect(dispatchLabel({ ...d, state: "working", waitReason: null }).label).toBe("작업 중");
    expect(dispatchLabel(null).label).toBe("저장");
  });

  it("기다리는 이유를 상태 옆에 바로 보여 준다(붙여넣기는 상태 문구로 충분)", () => {
    const d = { id: 1, requestId: 1, sessionKey: "k", sessionName: "n", paneId: null, mode: "now" as const, state: "queued" as const, marker: "m", createdAt: 0, deliveredAt: null, finishedAt: null, error: null, summary: null };
    expect(waitNote({ ...d, waitReason: "unknown-screen" })).toBe("입력칸 안 보임");
    expect(waitNote({ ...d, waitReason: "scrolled" })).toBe("터미널 스크롤 중");
    expect(waitNote({ ...d, waitReason: "no-pane" })).toBe("tmux 응답 없음");
    expect(waitNote({ ...d, waitReason: "paste" })).toBeNull();
    expect(waitNote({ ...d, state: "working", waitReason: null })).toBeNull();
  });

  it("세션을 알아보는 정보: 모델 effort · tmux 위치, 마지막으로 시킨 말", () => {
    expect(modelName("claude-opus-5-6")).toBe("Opus 5.6");
    expect(modelName("claude-haiku-5-5-20261001")).toBe("Haiku 5.5");
    expect(modelName("claude-fable-6")).toBe("Fable 6");
    expect(modelName("claude-opus-5-20261001")).toBe("Opus 5");
    expect(modelName("my-proxy-model")).toBe("my-proxy-model");
    const tmux = { session: "trio", windowId: "@1", windowIndex: 0, paneIndex: 2, paneId: "%4", paneCommand: "claude", inMode: false, via: "ancestry" as const };
    expect(sessionMeta(s({ model: "claude-opus-5-6", effort: "xhigh", tmux }))).toBe("Opus 5.6 xhigh · trio:0.2");
    expect(sessionMeta(s({ model: "claude-haiku-5-5" }))).toBe("Haiku 5.5");
    expect(sessionMeta(s({}))).toBe("");
    expect(lastPromptLine(s({ lastPrompt: "[switchboard #41] 여백 줄여줘\n- 대상: src/A.tsx" }))).toBe("#41 여백 줄여줘");
    expect(lastPromptLine(s({ lastPrompt: "\n계속 진행" }))).toBe("계속 진행");
    expect(sessionTitle(s({ name: "team5-tidy-frost", title: "스크롤바 여백", lastPrompt: "고쳐줘" }))).toBe("team5-tidy-frost\n스크롤바 여백\n/a\n❯ 고쳐줘");
  });

  it("짧은 소스 위치와 시간", () => {
    expect(sourceShort({ file: "http://127.0.0.1:5199/src/AvatarMenu.tsx?t=1", line: 10, lineApprox: true, framework: "react", via: "x" })).toEqual({
      short: "AvatarMenu.tsx:~10",
      full: "/src/AvatarMenu.tsx:~10",
    });
    expect(relativeTime(0, 30_000)).toBe("now");
    expect(relativeTime(0, 5 * 60_000)).toBe("5m");
    expect(relativeTime(0, 3 * 3_600_000)).toBe("3h");
    expect(elapsed(42_000)).toBe("0:42");
    expect(elapsed(3_723_000)).toBe("1:02:03");
  });
});
