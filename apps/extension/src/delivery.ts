import type { DispatchMode } from "@switchboard/protocol";
import { useCallback, useEffect, useState } from "react";

/**
 * 전달 방식(오버레이·사이드 패널 공용, storage.local `sb:delivery`).
 * - wait-idle(완료 후): 세션이 하던 작업을 끝내면 넣는다. 기본.
 * - now(즉시 전달): 작업 중이어도 바로 넣는다. Claude Code 대기열(회색)에 올라갔다가 작업 도중에 읽힌다.
 */
export const DELIVERY_KEY = "sb:delivery";

export function parseMode(v: unknown): DispatchMode {
  return v === "now" ? "now" : "wait-idle";
}

export const otherMode = (m: DispatchMode): DispatchMode => (m === "now" ? "wait-idle" : "now");

export async function loadMode(): Promise<DispatchMode> {
  try {
    return parseMode((await browser.storage.local.get(DELIVERY_KEY))[DELIVERY_KEY]);
  } catch {
    return "wait-idle";
  }
}

export async function saveMode(m: DispatchMode): Promise<void> {
  if (m === "wait-idle") await browser.storage.local.remove(DELIVERY_KEY);
  else await browser.storage.local.set({ [DELIVERY_KEY]: m });
}

/** 현재 전달 방식과 바꾸는 함수. 다른 탭·사이드 패널에서 바꿔도 따라간다. */
export function useDeliveryMode(): [DispatchMode, (m: DispatchMode) => void] {
  const [mode, setMode] = useState<DispatchMode>("wait-idle");
  useEffect(() => {
    let alive = true;
    void loadMode().then((m) => alive && setMode(m));
    const listener = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area === "local" && DELIVERY_KEY in changes) setMode(parseMode(changes[DELIVERY_KEY]!.newValue));
    };
    browser.storage.onChanged.addListener(listener);
    return () => {
      alive = false;
      browser.storage.onChanged.removeListener(listener);
    };
  }, []);
  const set = useCallback((m: DispatchMode) => {
    setMode(m);
    void saveMode(m);
  }, []);
  return [mode, set];
}
