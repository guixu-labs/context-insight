// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// 数据湖上传的分阶段计时器：每个阶段的耗时分开记、同名阶段累加、阶段出错也记耗时、当前阶段可读。

import { describe, it, expect } from 'vitest';
import { StageClock, describeStages, formatMs, stageLabel, summarizeStages } from '../../src/lib/lake/stage-clock';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** 同步等待（Atomics.wait 在主线程可用，vitest 跑在 node 里） */
const waitSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);


describe('StageClock', () => {
  it('按阶段分别记耗时；同名阶段执行多次时累加', async () => {
    const clock = new StageClock();
    await clock.run('stage', () => sleep(20));
    clock.sync('govern', () => waitSync(5));
    await clock.run('stage', () => sleep(20));
    const s = clock.stages;
    expect(Object.keys(s)).toEqual(['stage', 'govern']);
    expect(s.stage).toBeGreaterThanOrEqual(35);
    expect(s.govern).toBeGreaterThanOrEqual(4);
    expect(clock.totalMs()).toBeGreaterThanOrEqual(s.stage + s.govern);
  });

  it('阶段里出错：耗时照样记下，错误原样抛出，当前阶段恢复为外层的阶段', async () => {
    const clock = new StageClock();
    await expect(clock.run('push', async () => {
      expect(clock.current).toBe('push');
      expect(clock.currentLabel).toBe('推送');
      await sleep(10);
      throw new Error('push rejected');
    })).rejects.toThrow('push rejected');
    expect(clock.stages.push).toBeGreaterThanOrEqual(9);
    expect(clock.current).toBeNull();
    expect(clock.currentLabel).toBeNull();
  });

  it('嵌套的阶段：内层结束后当前阶段回到外层', async () => {
    const clock = new StageClock();
    await clock.run('outer', async () => {
      await clock.run('inner', () => sleep(1));
      expect(clock.current).toBe('outer');
    });
    expect(clock.stages).toEqual({ inner: expect.any(Number), outer: expect.any(Number) });
    expect(clock.stages.outer).toBeGreaterThanOrEqual(clock.stages.inner);
  });

  it('add：直接记一段量好的耗时，0 和负数不记', () => {
    const clock = new StageClock();
    clock.add('locate', 7);
    clock.add('locate', 3);
    clock.add('write', 0);
    clock.add('write', -1);
    expect(clock.stages).toEqual({ locate: 10 });
  });

  it('stages 返回的是副本，改它不影响计时器里的记录', () => {
    const clock = new StageClock();
    clock.add('a', 1);
    clock.stages.a = 999;
    expect(clock.stages.a).toBe(1);
  });

  it('describeStages / formatMs / stageLabel', () => {
    expect(describeStages({ prepare: 12, govern: 1500, push: 125_000 })).toBe('准备 12ms、敏感信息清洗 1.5s、推送 2m5s');
    expect(describeStages({})).toBe('（没有记录到阶段）');
    expect(describeStages({ custom: 10 })).toBe('custom 10ms');
    expect(summarizeStages({ push: 125_000, prepare: 12, govern: 1500, write: 300 })).toBe('用时 2m7s，其中 推送 2m5s、敏感信息清洗 1.5s、拷入文件 300ms');
    expect(summarizeStages({ push: 1000 }, 1)).toBe('用时 1.0s，其中 推送 1.0s');
    expect(summarizeStages({})).toBe('');
    expect(formatMs(999)).toBe('999ms');
    expect(formatMs(1000)).toBe('1.0s');
    expect(formatMs(59_940)).toBe('59.9s');
    expect(formatMs(60_000)).toBe('1m0s');
    expect(stageLabel('unknown-stage')).toBe('unknown-stage');
  });
});
