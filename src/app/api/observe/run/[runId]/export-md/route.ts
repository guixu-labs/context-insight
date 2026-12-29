// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See the License in the root of the software repository for the full text of the License.

// run 的 Markdown 导出：
// - 只有一个成员会话，或者地址里指定了成员（?member=<会话 id>）：导出这一个会话（与原来相同）
// - 多成员 run 且没有指定成员：导出整个 run（总览 + 每个成员一节）

import { NextRequest, NextResponse } from 'next/server';
import { forwardMemberRequest } from '@/lib/observe/run-member-forward';
import { GET as sessionGET } from '@/lib/observe/session-handlers/export-md';
import { exportRunToMarkdown, runMarkdownFileName } from '@/lib/export/run-markdown-export';
import { resolveRunScope } from '@/lib/run/observe/scope';
import { withRouteLog } from '@/lib/api-route';
import { prisma } from '@/lib/db';
import { logInfo } from '@/lib/logger';

export const GET = withRouteLog('observe/run/[runId]/export-md', async (request: NextRequest, { params }: { params: Promise<{ runId: string }> }) => {
  const { runId } = await params;
  const scope = await resolveRunScope(runId, prisma);
  if (!scope) {
    return NextResponse.json({ error: `Run not found: ${runId}`, reason: 'run-not-found' }, { status: 404 });
  }
  const member = request.nextUrl.searchParams.get('member') ?? (scope.members.length === 1 ? scope.members[0].taskId : null);
  if (member) return forwardMemberRequest(runId, sessionGET, request);

  const markdown = await exportRunToMarkdown(runId, prisma, scope);
  const filename = runMarkdownFileName(runId);
  logInfo('route:observe/run/[runId]/export-md', '运行已导出（md，全部成员）', { runId, members: scope.members.length, bytes: markdown.length });
  return new NextResponse(markdown, {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
});
