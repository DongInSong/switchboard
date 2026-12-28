import { EventEmitter } from "node:events";
import type { Dispatch, Session, SessionSnapshot } from "@switchboard/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emptyActivity, type Activity } from "../activity/transcript.ts";
import type { ProcStat } from "../registry/proc.ts";
import { Store } from "../store.ts";
import { sampleCapture } from "../testing/fixtures.ts";
import { Dispatcher, summarize } from "./dispatcher.ts";
import { inputHasPaste, isPlaceholderLine, readInputBox } from "./screen.ts";
import type { PaneInfo, TmuxLike } from "./tmux-driver.ts";

const RULE = "─".repeat(60);
function screen(input: string, extraAbove = "● 이전 응답"): string {
  const [first = "", ...rest] = input.split("\n");
  return [extraAbove, RULE, `❯ ${first}`, ...rest.map((l) => `  ${l}`), RULE, "  ╭╴◆ Haiku", "  ⏵⏵ auto mode on"].join("\n");
}

describe("readInputBox", () => {
  it("빈 입력칸, 글이 있는 입력칸, 여러 줄", () => {
    expect(readInputBox(screen(""))).toEqual({ state: "empty", text: "" });
    expect(readInputBox(screen("abc 치다 만 글"))).toEqual({ state: "text", text: "abc 치다 만 글" });
    expect(readInputBox(screen("[switchboard #3] 줄1\n- 줄2")).text).toBe("[switchboard #3] 줄1\n- 줄2");
  });

  it("기록에 남은 예전 ❯ 줄이 아니라 맨 아래 입력칸을 본다", () => {
    const s = screen("", ["❯ 예전 프롬프트", "● 응답"].join("\n"));
    expect(readInputBox(s).state).toBe("empty");
  });

  it("대화상자처럼 입력칸 모양이 아니면 unknown", () => {
    expect(readInputBox(["Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n")).state).toBe("unknown");
    expect(readInputBox([RULE, " Allow this edit?", RULE].join("\n")).state).toBe("unknown");
  });

  it("흐린 안내 문구(placeholder)는 빈 칸으로 본다", () => {
    const raw = [RULE, '❯ \x1b[2mTry "fix lint errors"\x1b[22m', RULE, "  status"].join("\n");
    expect(isPlaceholderLine('❯ \x1b[2mTry "x"')).toBe(true);
    expect(isPlaceholderLine("❯ hello")).toBe(false);
    expect(readInputBox(raw).state).toBe("empty");
  });

  it("붙여넣기 확인: 마커가 보이거나 접힌 붙여넣기 표시", () => {
    expect(inputHasPaste(readInputBox(screen("[switchboard #7] 요청")), "[switchboard #7]")).toBe(true);
    expect(inputHasPaste(readInputBox(screen("[Pasted text #1 +7 lines]")), "[switchboard #7]")).toBe(true);
    expect(inputHasPaste(readInputBox(screen("")), "[switchboard #7]")).toBe(false);
  });
});

// ---------------------------------------------------------------- 가짜 세계

class FakeWorld {
  /** undefined: Claude Code가 우리가 모르는 상태값을 적음 */
  status: "idle" | "busy" | "waiting" | undefined = "idle";
  /** 사용자가 tmux 스크롤(복사 모드) 중 */
  scrolled = false;
  /** tmux가 세션의 창을 못 돌려줌 */
  noPane = false;
  input = "";
  dialog = false;
  pasteWorks = true;
  enterWorks = true;
  /** Enter를 받으면 이 시간 뒤 busy → reply 남기고 idle */
  submitted: string[] = [];
  activity: Activity = emptyActivity();
  registry = new (class extends EventEmitter {
    readonly w: FakeWorld;
    constructor(w: FakeWorld) {
      super();
      this.w = w;
    }
    get snapshot(): SessionSnapshot {
      return this.w.snapshot();
    }
    async refresh() {
      return this.w.snapshot();
    }
  })(this);

  session(): Session {
    return {
      key: "s1",
      sessionId: "sid-1",
      name: "app-71",
      kind: "interactive",
      cwd: "/repo",
      startedAt: 1,
      pid: 500,
      procStart: "777",
      ...(this.status ? { status: this.status } : {}),
      ...(this.noPane
        ? { dispatchable: false, notDispatchableReason: "no-tmux" as const }
        : { dispatchable: true, tmux: { session: "t", windowId: "@1", windowIndex: 0, paneId: "%4", paneCommand: "claude", inMode: false, via: "ancestry" as const } }),
      recentPrompts: [],
      recentFiles: [],
    };
  }

  snapshot(): SessionSnapshot {
    return { sessions: [this.session()], takenAt: Date.now(), tmuxRunning: true, warnings: [] };
  }

  setStatus(s: FakeWorld["status"]) {
    this.status = s;
    this.registry.emit("change", this.snapshot());
  }

  tmux: TmuxLike = {
    paneInfo: async (id): Promise<PaneInfo | null> => (id === "%4" ? { paneId: "%4", panePid: 400, command: "claude", inMode: this.scrolled, dead: false } : null),
    exitScroll: async () => {
      this.scrolled = false;
      return true;
    },
    capture: async () => (this.dialog ? "Allow?\n❯ 1. Yes" : screen(this.input)),
    paste: async (_id, text) => {
      if (!this.pasteWorks) return true; // 명령은 성공했지만 화면에 안 들어감
      this.input = text;
      return true;
    },
    enter: async () => {
      if (!this.enterWorks || this.scrolled) return true; // 스크롤 중의 Enter는 tmux가 먹는다
      const text = this.input;
      this.input = "";
      this.submitted.push(text);
      this.activity.events.push({ kind: "prompt", text, at: Date.now() });
      this.setStatus("busy");
      setTimeout(() => {
        this.activity.events.push({ kind: "assistant", text: "드롭다운 위치를 고쳤습니다.", at: Date.now() });
        this.setStatus("idle");
      }, 30);
      return true;
    },
  };

  readStat = async (pid: number): Promise<ProcStat | null> =>
    pid === 500 ? { pid: 500, comm: "claude", ppid: 400, startTime: "777" } : pid === 400 ? { pid: 400, comm: "bash", ppid: 1, startTime: "1" } : null;
}

const FAST = { pasteDelayMs: 2, pasteVisibleMs: 30, verifyTimeoutMs: 200, verifyPollMs: 5, waitPollMs: 20, goneGraceMs: 60, settleGraceMs: 400 };

let store: Store;
let world: FakeWorld;
let updates: Dispatch[];
let dispatcher: Dispatcher;

function setup() {
  store = new Store(":memory:");
  world = new FakeWorld();
  updates = [];
  dispatcher = new Dispatcher({
    store,
    registry: world.registry,
    tmux: world.tmux,
    activity: { get: async () => world.activity },
    readStat: world.readStat,
    onUpdate: (d) => updates.push(d),
    config: FAST,
  });
}

function newRequest(prompt: string): number {
  const capId = `c-${Math.random().toString(36).slice(2)}`;
  store.insertCapture({ id: capId, createdAt: 1, url: "http://localhost:5199/", origin: "http://localhost:5199", title: "t", dir: "/tmp/c", capture: sampleCapture() });
  const id = store.reserveRequest(capId, "text", "s1", 1);
  store.fillRequest(id, prompt.replace("#N", `#${id}`), "/tmp/c/context.md");
  return id;
}

async function until(fn: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

beforeEach(setup);
afterEach(async () => {
  dispatcher.stop();
  await new Promise((r) => setTimeout(r, 60));
  store.close();
});

describe("Dispatcher", () => {
  it("유휴 세션: 붙여넣기 → 확인 → Enter → 작업 중 → 완료(응답 요약)", async () => {
    const id = newRequest("[switchboard #N] 드롭다운이 잘림\n- 대상: src/A.tsx");
    const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.state === "done");
    const final = store.getDispatch(d.id)!;
    expect(final.summary).toBe("드롭다운 위치를 고쳤습니다.");
    expect(final.deliveredAt).not.toBeNull();
    expect(world.submitted).toEqual([`[switchboard #${id}] 드롭다운이 잘림\n- 대상: src/A.tsx`]);
    const states = updates.map((u) => u.state);
    expect(states[0]).toBe("queued");
    expect(states).toContain("delivering");
    expect(states.at(-1)).toBe("done");
  });

  it("VS Code 세션: 탭을 띄우고 붙여넣기를 기다렸다가, 기록에 마커가 보이면 추적 → 완료", async () => {
    const opened: string[] = [];
    dispatcher.stop();
    dispatcher = new Dispatcher({
      store,
      registry: world.registry,
      tmux: world.tmux,
      activity: { get: async () => world.activity },
      readStat: world.readStat,
      onUpdate: (d) => updates.push(d),
      config: FAST,
      openSession: async (s) => {
        opened.push(s.sessionId!);
        return true;
      },
    });
    const vs = { ...world.session(), tmux: undefined, surface: "vscode" as const, delivery: "vscode" as const };
    world.session = () => ({ ...vs, status: world.status });
    const id = newRequest("[switchboard #N] 버튼 색");
    const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.waitReason === "paste");
    await new Promise((r) => setTimeout(r, 50));
    expect(opened).toEqual(["sid-1"]);
    expect(store.getDispatch(d.id)?.state).toBe("queued");
    expect(world.submitted).toEqual([]); // tmux로는 아무것도 안 함
    // 사용자가 VS Code에 붙여 넣고 Enter
    world.activity.events.push({ kind: "prompt", text: `[switchboard #${id}] 버튼 색`, at: Date.now() });
    world.setStatus("busy");
    await until(() => store.getDispatch(d.id)?.state === "working");
    world.activity.events.push({ kind: "assistant", text: "색을 맞췄습니다.", at: Date.now() });
    world.setStatus("idle");
    await until(() => store.getDispatch(d.id)?.state === "done");
    expect(store.getDispatch(d.id)?.summary).toBe("색을 맞췄습니다.");
  });

  it("VS Code 세션: 붙여 넣지 않으면 시간 초과로 실패, 대기 중엔 취소 가능", async () => {
    dispatcher.stop();
    dispatcher = new Dispatcher({ store, registry: world.registry, tmux: world.tmux, activity: { get: async () => world.activity }, readStat: world.readStat, config: { ...FAST, pasteTimeoutMs: 80 } });
    const vs = { ...world.session(), tmux: undefined, delivery: "vscode" as const };
    world.session = () => vs;
    const a = dispatcher.enqueue(newRequest("[switchboard #N] a"), vs, "wait-idle", "[switchboard #999]");
    await until(() => store.getDispatch(a.id)?.state === "failed");
    expect(store.getDispatch(a.id)?.error).toBe("붙여 넣지 않음(시간 초과)");
    dispatcher.stop();
    dispatcher = new Dispatcher({ store, registry: world.registry, tmux: world.tmux, activity: { get: async () => world.activity }, readStat: world.readStat, config: FAST });
    const b = dispatcher.enqueue(newRequest("[switchboard #N] b"), vs, "wait-idle", "[switchboard #998]");
    await until(() => store.getDispatch(b.id)?.waitReason === "paste");
    expect(dispatcher.cancel(b.id)?.state).toBe("cancelled");
  });

  it("작업 중이면 예약으로 기다렸다가 유휴가 되면 보낸다", async () => {
    world.setStatus("busy");
    const id = newRequest("[switchboard #N] a");
    const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.waitReason === "busy");
    expect(world.submitted).toEqual([]);
    world.setStatus("idle");
    await until(() => store.getDispatch(d.id)?.state === "done");
    expect(world.submitted).toHaveLength(1);
  });

  describe("백그라운드 에이전트만 도는 중(레지스트리는 busy, 메인 턴은 끝남, 실측 2.1.317)", () => {
    /** Enter를 받으면 메인 턴이 돌고 30ms 뒤 끝나지만, 백그라운드 에이전트 때문에 레지스트리는 계속 busy. 기록은 늦게 잡힌다. */
    function backgroundWorld() {
      const turnAtEnter: (number | undefined)[] = [];
      world.tmux.enter = async () => {
        if (!world.enterWorks) return true;
        turnAtEnter.push(world.activity.turnEndedAt);
        const text = world.input;
        world.input = "";
        world.submitted.push(text);
        // 기록이 늦게 잡히는 경우: 프롬프트·턴 끝을 30ms 뒤에 한꺼번에
        setTimeout(() => {
          world.activity.events.push({ kind: "prompt", text, at: Date.now() - 30 }, { kind: "assistant", text: "끝", at: Date.now() });
          world.activity.turnEndedAt = Date.now();
        }, 30);
        return true;
      };
      return turnAtEnter;
    }

    it("메인 턴이 끝났으면 예약에서 풀어 보내고, 작업 중으로 두었다가 레지스트리가 유휴가 되면 완료", async () => {
      backgroundWorld();
      world.setStatus("busy");
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.waitReason === "busy");
      expect(world.submitted).toEqual([]);
      world.activity.turnEndedAt = Date.now();
      await until(() => world.submitted.length === 1);
      await until(() => store.getDispatch(d.id)?.state === "working");
      await new Promise((r) => setTimeout(r, 60));
      expect(store.getDispatch(d.id)?.state).toBe("working");
      world.setStatus("idle");
      await until(() => store.getDispatch(d.id)?.state === "done");
    });

    it("방금 넣은 요청의 턴이 기록에 잡히기 전에는 다음 요청을 겹쳐 넣지 않는다", async () => {
      const turnAtEnter = backgroundWorld();
      world.setStatus("busy");
      world.activity.turnEndedAt = Date.now() - 1000;
      const a = newRequest("[switchboard #N] a");
      const b = newRequest("[switchboard #N] b");
      dispatcher.enqueue(a, world.session(), "wait-idle", `[switchboard #${a}]`);
      const db = dispatcher.enqueue(b, world.session(), "wait-idle", `[switchboard #${b}]`);
      await until(() => world.submitted.length === 2);
      const first = store.getDispatch(db.id - 1)!;
      // 두 번째 Enter 때 보인 턴 끝은 첫 요청을 넣은 뒤의 것
      expect(turnAtEnter[1]).toBeGreaterThan(first.deliveredAt!);
    });

    it("이미 busy였으면 busy를 제출 증거로 쓰지 않는다(Enter가 안 먹으면 실패)", async () => {
      backgroundWorld();
      world.enterWorks = false;
      world.setStatus("busy");
      world.activity.turnEndedAt = Date.now();
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.state === "failed");
      expect(store.getDispatch(d.id)?.error).toContain("확인 안 됨");
    });

    it("턴이 다시 돌면(에이전트 완료 알림 등) 기다린다", async () => {
      world.setStatus("busy");
      world.activity.turnEndedAt = undefined;
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.waitReason === "busy");
      await new Promise((r) => setTimeout(r, 60));
      expect(world.submitted).toEqual([]);
      dispatcher.cancel(d.id);
    });
  });

  describe("즉시 전달(now): 작업 중이어도 넣는다 (실측 2.1.318)", () => {
    /** 작업 중인 세션: Enter를 받으면 입력칸이 비고(대기열에 올라감) 레지스트리는 계속 busy. */
    function queueWorld() {
      world.tmux.enter = async () => {
        if (!world.enterWorks) return true;
        world.submitted.push(world.input);
        world.input = "";
        return true;
      };
      world.activity.events.push({ kind: "prompt", text: "사용자가 직접 시킨 작업", at: Date.now() });
      world.activity.turnEndedAt = undefined;
      world.setStatus("busy");
    }
    const endTurn = (text: string) => {
      world.activity.events.push({ kind: "assistant", text, at: Date.now() });
      world.activity.turnEndedAt = Date.now();
    };

    it("턴 도중에 합쳐지면 그 턴이 끝날 때 완료, 최종 답변은 턴 전체의 끝", async () => {
      queueWorld();
      const id = newRequest("[switchboard #N] 이것도");
      const d = dispatcher.enqueue(id, world.session(), "now", `[switchboard #${id}]`);
      await until(() => world.submitted.length === 1);
      await until(() => store.getDispatch(d.id)?.state === "working");
      expect(store.getDispatch(d.id)?.waitReason).toBeNull();
      // 다음 도구 호출 사이에 턴에 합쳐지고, 턴이 끝난다
      world.activity.events.push({ kind: "tool", at: Date.now() }, { kind: "queued", text: world.submitted[0]!, at: Date.now() }, { kind: "tool", at: Date.now() });
      endTurn("둘 다 고쳤습니다.");
      world.setStatus("idle");
      await until(() => store.getDispatch(d.id)?.state === "done");
      expect(store.getDispatch(d.id)?.summary).toBe("둘 다 고쳤습니다.");
    });

    it("앞 턴이 끝나고 새 턴이 시작되기 전 잠깐 보이는 유휴는 완료가 아니다", async () => {
      queueWorld();
      const id = newRequest("[switchboard #N] 다음 것");
      const d = dispatcher.enqueue(id, world.session(), "now", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.state === "working");
      endTurn("앞 작업 끝");
      world.setStatus("idle");
      await new Promise((r) => setTimeout(r, 80));
      expect(store.getDispatch(d.id)?.state).toBe("working");
      // 대기열에서 나와 새 턴으로
      world.activity.events.push({ kind: "prompt", text: world.submitted[0]!, at: Date.now() });
      world.activity.turnEndedAt = undefined;
      world.setStatus("busy");
      await new Promise((r) => setTimeout(r, 30));
      endTurn("다음 것도 했습니다.");
      world.setStatus("idle");
      await until(() => store.getDispatch(d.id)?.state === "done");
      expect(store.getDispatch(d.id)?.summary).toBe("다음 것도 했습니다.");
    });

    it("기록에서 턴 끝을 끝내 못 보면 잠시 뒤 그대로 완료", async () => {
      queueWorld();
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "now", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.state === "working");
      world.setStatus("idle");
      await new Promise((r) => setTimeout(r, 80));
      expect(store.getDispatch(d.id)?.state).toBe("working");
      await until(() => store.getDispatch(d.id)?.state === "done");
      expect(store.getDispatch(d.id)?.summary).toBeNull();
    });

    it("기다리던 완료 후 요청이 있어도 먼저 넣고, 그 요청은 대기열에 남는다", async () => {
      queueWorld();
      const a = newRequest("[switchboard #N] 완료 후");
      const b = newRequest("[switchboard #N] 즉시");
      const da = dispatcher.enqueue(a, world.session(), "wait-idle", `[switchboard #${a}]`);
      await until(() => store.getDispatch(da.id)?.waitReason === "busy");
      const db = dispatcher.enqueue(b, world.session(), "now", `[switchboard #${b}]`);
      await until(() => store.getDispatch(db.id)?.state === "working");
      expect(world.submitted).toEqual([`[switchboard #${b}] 즉시`]);
      await new Promise((r) => setTimeout(r, 60));
      expect(store.getDispatch(da.id)).toMatchObject({ state: "queued", waitReason: "busy" });
      dispatcher.cancel(da.id);
    });

    it("권한 확인 중이거나 치다 만 글이 있으면 즉시 전달도 기다린다", async () => {
      world.setStatus("waiting");
      world.dialog = true;
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "now", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.waitReason === "waiting");
      world.dialog = false;
      world.input = "내가 치던 글";
      world.setStatus("busy");
      await until(() => store.getDispatch(d.id)?.waitReason === "input");
      expect(world.submitted).toEqual([]);
      dispatcher.cancel(d.id);
    });
  });

  describe("처음 보는 상태값(레지스트리 형식이 바뀜): 막지 않고 화면과 기록으로 판단", () => {
    it("입력칸이 비어 있으면 보내고, 기록에서 턴이 끝나면 완료", async () => {
      world.status = undefined;
      world.tmux.enter = async () => {
        const text = world.input;
        world.input = "";
        world.submitted.push(text);
        world.activity.events.push({ kind: "prompt", text, at: Date.now() });
        world.activity.turnEndedAt = undefined;
        return true;
      };
      for (const mode of ["now", "wait-idle"] as const) {
        const id = newRequest("[switchboard #N] a");
        const d = dispatcher.enqueue(id, world.session(), mode, `[switchboard #${id}]`);
        await until(() => store.getDispatch(d.id)?.state === "delivered");
        // 유휴라는 근거가 없으므로 턴이 끝난 기록이 나올 때까지 완료로 치지 않는다
        store.updateDispatch(d.id, { state: "working", deliveredAt: Date.now() - 6000 });
        await new Promise((r) => setTimeout(r, 60));
        expect(store.getDispatch(d.id)?.state).toBe("working");
        world.activity.events.push({ kind: "assistant", text: "끝", at: Date.now() });
        world.activity.turnEndedAt = Date.now();
        await until(() => store.getDispatch(d.id)?.state === "done");
      }
      expect(world.submitted).toHaveLength(2);
    });

    it("완료 후: 기록에서 턴이 도는 중이면 기다린다", async () => {
      world.status = undefined;
      world.activity.events.push({ kind: "prompt", text: "직접 시킨 일", at: Date.now() });
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.waitReason === "busy");
      expect(world.submitted).toEqual([]);
      world.activity.turnEndedAt = Date.now();
      await until(() => world.submitted.length === 1);
    });

    it("화면이 대화상자면 즉시 전달도 입력하지 않는다", async () => {
      world.status = undefined;
      world.dialog = true;
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "now", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.waitReason === "unknown-screen");
      await new Promise((r) => setTimeout(r, 60));
      expect(world.submitted).toEqual([]);
      dispatcher.cancel(d.id);
    });
  });

  describe("tmux 스크롤 중", () => {
    it("즉시 전달은 스크롤을 풀고 넣는다", async () => {
      world.scrolled = true;
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "now", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.state === "done");
      expect(world.scrolled).toBe(false);
      expect(world.submitted).toHaveLength(1);
    });

    it("완료 후는 스크롤을 건드리지 않고 기다린다", async () => {
      world.scrolled = true;
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.waitReason === "scrolled");
      await new Promise((r) => setTimeout(r, 60));
      expect(world.scrolled).toBe(true);
      expect(world.submitted).toEqual([]);
      world.scrolled = false;
      await until(() => store.getDispatch(d.id)?.state === "done");
    });

    it("어차피 못 넣을 상황(치다 만 글)이면 즉시 전달도 스크롤을 풀지 않는다", async () => {
      world.scrolled = true;
      world.input = "내가 치던 글";
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, world.session(), "now", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.waitReason === "input");
      expect(world.scrolled).toBe(true);
      dispatcher.cancel(d.id);
    });
  });

  describe("tmux가 창을 못 돌려줄 때", () => {
    it("잠깐이면 기다렸다가 보낸다(#239: 한 번 실패로 요청을 버렸음)", async () => {
      const s = world.session();
      world.noPane = true;
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, s, "now", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.waitReason === "no-pane");
      world.noPane = false;
      await until(() => store.getDispatch(d.id)?.state === "done");
      expect(world.submitted).toHaveLength(1);
    });

    it("계속되면 이유를 남기고 실패", async () => {
      const s = world.session();
      world.noPane = true;
      const id = newRequest("[switchboard #N] a");
      const d = dispatcher.enqueue(id, s, "now", `[switchboard #${id}]`);
      await until(() => store.getDispatch(d.id)?.state === "failed");
      expect(store.getDispatch(d.id)?.error).toContain("보낼 수 없는 세션");
    });
  });

  it("완료 후: 턴이 시작되기 전에 보이는 유휴는 완료가 아니다", async () => {
    world.tmux.enter = async () => {
      const text = world.input;
      world.input = "";
      world.submitted.push(text);
      world.activity.events.push({ kind: "prompt", text, at: Date.now() });
      return true;
    };
    const id = newRequest("[switchboard #N] a");
    const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.state === "delivered");
    store.updateDispatch(d.id, { deliveredAt: Date.now() - 6000 });
    await new Promise((r) => setTimeout(r, 80));
    expect(store.getDispatch(d.id)?.state).toBe("delivered");
    world.activity.events.push({ kind: "assistant", text: "했습니다.", at: Date.now() });
    world.activity.turnEndedAt = Date.now();
    await until(() => store.getDispatch(d.id)?.state === "done");
    expect(store.getDispatch(d.id)?.summary).toBe("했습니다.");
  });

  it("응답 대기(권한 확인) 중에는 절대 입력하지 않는다", async () => {
    world.setStatus("waiting");
    world.dialog = true;
    const id = newRequest("[switchboard #N] a");
    const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.waitReason === "waiting");
    await new Promise((r) => setTimeout(r, 60));
    expect(world.submitted).toEqual([]);
    expect(world.input).toBe("");
    // 사용자가 터미널에서 응답 → 유휴
    world.dialog = false;
    world.setStatus("idle");
    await until(() => store.getDispatch(d.id)?.state === "done");
  });

  it("status가 유휴여도 화면이 대화상자면 입력하지 않는다", async () => {
    world.dialog = true;
    const id = newRequest("[switchboard #N] a");
    const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.waitReason === "unknown-screen");
    expect(world.submitted).toEqual([]);
    dispatcher.cancel(d.id);
    expect(store.getDispatch(d.id)?.state).toBe("cancelled");
  });

  it("사용자가 치다 만 글이 있으면 덮어쓰지 않고 기다린다", async () => {
    world.input = "내가 치던 글";
    const id = newRequest("[switchboard #N] a");
    const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.waitReason === "input");
    expect(world.input).toBe("내가 치던 글");
    world.input = "";
    world.registry.emit("change", world.snapshot());
    await until(() => store.getDispatch(d.id)?.state === "done");
  });

  it("붙여 넣은 내용이 안 보이면 Enter를 누르지 않고 실패", async () => {
    world.pasteWorks = false;
    const id = newRequest("[switchboard #N] a");
    const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.state === "failed");
    expect(store.getDispatch(d.id)?.error).toContain("입력하지 않음");
    expect(world.submitted).toEqual([]);
  });

  it("제출이 확인되지 않으면 Enter를 다시 보내지 않고 실패로 남긴다", async () => {
    world.enterWorks = false;
    const id = newRequest("[switchboard #N] a");
    const d = dispatcher.enqueue(id, world.session(), "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.state === "failed");
    expect(store.getDispatch(d.id)?.error).toContain("확인 안 됨");
  });

  it("세션이 사라지면 잠시 기다린 뒤 실패", async () => {
    const id = newRequest("[switchboard #N] a");
    const gone = { ...world.session(), key: "nope" };
    const d = dispatcher.enqueue(id, gone, "wait-idle", `[switchboard #${id}]`);
    await until(() => store.getDispatch(d.id)?.state === "failed");
    expect(store.getDispatch(d.id)?.error).toBe("세션이 없음");
  });

  it("같은 세션의 요청은 순서대로 하나씩", async () => {
    const a = newRequest("[switchboard #N] 첫째");
    const b = newRequest("[switchboard #N] 둘째");
    const da = dispatcher.enqueue(a, world.session(), "wait-idle", `[switchboard #${a}]`);
    const db = dispatcher.enqueue(b, world.session(), "wait-idle", `[switchboard #${b}]`);
    await until(() => store.getDispatch(db.id)?.state === "done" && store.getDispatch(da.id)?.state === "done", 4000);
    expect(world.submitted.map((t) => t.split(" ").slice(2).join(" "))).toEqual(["첫째", "둘째"]);
  });

  it("앞 요청이 막히면 뒤에 줄 선 요청에도 이유가 보이고, 풀리면 차례로 들어간다", async () => {
    world.input = "내가 치던 글";
    const a = newRequest("[switchboard #N] 첫째");
    const b = newRequest("[switchboard #N] 둘째");
    const da = dispatcher.enqueue(a, world.session(), "now", `[switchboard #${a}]`);
    const db = dispatcher.enqueue(b, world.session(), "now", `[switchboard #${b}]`);
    await until(() => store.getDispatch(da.id)?.waitReason === "input" && store.getDispatch(db.id)?.waitReason === "input");
    world.input = "";
    await until(() => store.getDispatch(db.id)?.state === "done" && store.getDispatch(da.id)?.state === "done", 4000);
    expect(world.submitted).toHaveLength(2);
  });

  it("재시작 복구: 입력 도중이던 것은 실패, 예약은 다시 처리", async () => {
    const a = newRequest("[switchboard #N] a");
    const b = newRequest("[switchboard #N] b");
    const da = store.insertDispatch({ requestId: a, sessionKey: "s1", sessionName: "app", paneId: "%4", mode: "wait-idle", marker: `[switchboard #${a}]`, createdAt: 1 });
    store.updateDispatch(da.id, { state: "delivering" });
    const db = store.insertDispatch({ requestId: b, sessionKey: "s1", sessionName: "app", paneId: "%4", mode: "wait-idle", marker: `[switchboard #${b}]`, createdAt: 2 });
    dispatcher.resume();
    expect(store.getDispatch(da.id)?.state).toBe("failed");
    await until(() => store.getDispatch(db.id)?.state === "done");
  });
});

describe("summarize", () => {
  it("표·코드로 시작하면 건너뛰고 첫 문단에서 기호를 걷는다", () => {
    expect(summarize("| a | b |\n| - | - |\n\n**드롭다운** 위치를 `fixed`로 고쳤습니다.\n\n자세히…")).toBe("드롭다운 위치를 fixed로 고쳤습니다.");
    expect(summarize("x".repeat(400))).toHaveLength(300);
  });
});
