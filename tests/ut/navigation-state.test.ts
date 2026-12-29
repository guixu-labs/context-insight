// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance
// with the License. THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND,
// EITHER EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR
// FITNESS FOR A PARTICULAR PURPOSE. See the License for the specific language governing permissions and
// limitations under the License.

// 站内跳转的状态机（src/components/layout/navigation/navigation-state.ts）：
// 各个时间点进入哪个阶段、什么时候算到达、哪些情况不算跳转。

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BACK_TARGET,
  NAV_ARRIVE_MS,
  NAV_GIVE_UP_MS,
  NAV_STALLED_AFTER_MS,
  NAV_WAITING_AFTER_MS,
  arriveNavigation,
  beginNavigation,
  endNavigation,
  getNavigation,
  sameLocation,
  subscribeNavigation,
} from "@/components/layout/navigation/navigation-state";

function idle(): void {
  endNavigation();
  vi.clearAllTimers();
}

describe("sameLocation", () => {
  it("路径和查询参数相同才算同一页；参数顺序、锚点、转义写法不影响", () => {
    expect(sameLocation("/run/a", "/run/a")).toBe(true);
    expect(sameLocation("/?kind=run", "/?kind=run")).toBe(true);
    expect(sameLocation("/?a=1&b=2", "/?b=2&a=1")).toBe(true);
    expect(sameLocation("/settings#top", "/settings")).toBe(true);
    expect(sameLocation("/run/a%20b", "/run/a b")).toBe(true);
    expect(sameLocation("/run/a", "/run/b")).toBe(false);
    expect(sameLocation("/", "/?kind=run")).toBe(false);
    expect(sameLocation("/?a=1", "/?a=2")).toBe(false);
  });
});

describe("站内跳转的状态", () => {
  afterEach(() => {
    idle();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("按时间点推进：等待 → 退后 → 盖骨架；到了以后滑入，随后回到空闲", () => {
    vi.useFakeTimers();
    beginNavigation("/settings");
    expect(getNavigation()).toMatchObject({ phase: "pending", target: "/settings", direction: "forward" });

    vi.advanceTimersByTime(NAV_WAITING_AFTER_MS);
    expect(getNavigation().phase).toBe("waiting");

    vi.advanceTimersByTime(NAV_STALLED_AFTER_MS - NAV_WAITING_AFTER_MS);
    expect(getNavigation().phase).toBe("stalled");

    arriveNavigation("/settings");
    expect(getNavigation()).toMatchObject({ phase: "arriving", direction: "forward" });

    vi.advanceTimersByTime(NAV_ARRIVE_MS);
    expect(getNavigation().phase).toBe("idle");
  });

  it("快就能到的跳转：到达时还在 pending，同样算到达", () => {
    vi.useFakeTimers();
    beginNavigation("/settings");
    vi.advanceTimersByTime(50);
    arriveNavigation("/settings");
    expect(getNavigation().phase).toBe("arriving");
  });

  it("地址变成的不是要去的地址，不算到达", () => {
    vi.useFakeTimers();
    beginNavigation("/settings");
    arriveNavigation("/other");
    expect(getNavigation()).toMatchObject({ phase: "pending", target: "/settings" });
  });

  it("回退：事先不知道地址，地址一变就算到达，方向是 back", () => {
    vi.useFakeTimers();
    beginNavigation(BACK_TARGET);
    expect(getNavigation()).toMatchObject({ phase: "pending", direction: "back" });
    arriveNavigation("/anywhere");
    expect(getNavigation()).toMatchObject({ phase: "arriving", direction: "back" });
  });

  it("点的是当前页面的链接：不算跳转", () => {
    vi.stubGlobal("window", { location: { pathname: "/settings", search: "" } });
    beginNavigation("/settings");
    expect(getNavigation().phase).toBe("idle");
  });

  it("这么久没等到新页面就不再提示", () => {
    vi.useFakeTimers();
    beginNavigation("/settings");
    vi.advanceTimersByTime(NAV_GIVE_UP_MS);
    expect(getNavigation().phase).toBe("idle");
  });

  it("等新页面期间又点了别的链接：以新的一次为准", () => {
    vi.useFakeTimers();
    beginNavigation("/settings");
    vi.advanceTimersByTime(NAV_STALLED_AFTER_MS + 1);
    beginNavigation("/");
    expect(getNavigation()).toMatchObject({ phase: "pending", target: "/" });
    arriveNavigation("/settings");
    expect(getNavigation().phase).toBe("pending");
    arriveNavigation("/");
    expect(getNavigation().phase).toBe("arriving");
  });

  it("每次阶段变化都会通知订阅的一方；空闲时地址变化不通知", () => {
    vi.useFakeTimers();
    const listener = vi.fn();
    const unsubscribe = subscribeNavigation(listener);
    arriveNavigation("/");
    expect(listener).not.toHaveBeenCalled();

    beginNavigation("/settings");
    vi.advanceTimersByTime(NAV_STALLED_AFTER_MS);
    arriveNavigation("/settings");
    // 开始、退后、盖骨架、到达
    expect(listener).toHaveBeenCalledTimes(4);
    unsubscribe();
    endNavigation();
    expect(listener).toHaveBeenCalledTimes(4);
  });
});
