// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

const BRAND_NAME = "Context-Insight"
const BRAND_SLUG = BRAND_NAME.toLowerCase().replace(/[^a-z0-9]+/g, "-")
const BRAND_DESCRIPTION = `${BRAND_NAME} — LLM Agent Session Observability`
const BRAND_CONFIG_DIR_SUFFIX = `.${BRAND_SLUG}`
const BRAND_CLI_ALIAS = "ctxi"

// 数据格式标识 —— 恒为 "context-insight"（cannbot 变体打包期不翻转，
// 见 scripts/pack-cannbot.mjs 的契约保留边界）
const BRAND_SOURCE_TYPE = "context-insight"

// 存量数据读侧兜底：容器身份冒充期落库的 framework 旧值 "cannbot-insight"
// （≤0.2.40 品牌）——只读不写，新数据一律写 BRAND_SOURCE_TYPE。读侧把它与
// 当前值同义识别，避免品牌更名把存量误标行误判为空显示/非已知源。
const BRAND_SOURCE_TYPE_LEGACY = "cannbot-insight"

// 品牌更名前的旧数据目录（≤0.2.40）：git-lfs 私有件跨代复用探测清单——
// 旧目录里 pin 同版本的健康二进制直接拷贝，免去更名后重复下载
const BRAND_LEGACY_CONFIG_DIRS = [".cannbot-insight"]

// 数据仓（context-bay lake）里 commit 的机器身份——库调用方显式传 author（缺省链
// 落 context-bay 自己的身份，insight 不用）。上传（会话 / 运行包）用 insight 身份；
// 备注等 viewer 标注沿旧身份 lake-viewer（git log 作者与切换到 context-bay 之前连续）。
// cannbot 变体经 pack-cannbot 规则翻转 BRAND_GIT_IDENT（数据仓内 author 显示名与
// cannbot 时代连续）；lake-viewer 不翻（切换前也不翻）。整行字面量是翻转规则的锚点。
const BRAND_GIT_IDENT = { name: "context-insight", email: "insight@localhost" }
const LAKE_VIEWER_GIT_IDENT = { name: "lake-viewer", email: "viewer@localhost" }

/** framework/sourceType 是否品牌容器标识（含存量旧值读侧兼容）。 */
function isBrandSourceType(value: string | null | undefined): boolean {
  return value === BRAND_SOURCE_TYPE || value === BRAND_SOURCE_TYPE_LEGACY
}

// 数据湖显示名：context 主体用 "contextBay"，cannbot 变体经 pack-cannbot 翻转为 "CANNbay"
const BAY_NAME = "contextBay"

// viewer 显示名（首页页头「数据仓」入口按钮的文案；viewer 本体是 context-bay 仓的
// apps/viewer，V2 起 insight 只跳转、不再内嵌它的界面）
const BAY_VIEWER_NAME = "contextBay Viewer"

export { BRAND_NAME, BRAND_SLUG, BRAND_DESCRIPTION, BRAND_CONFIG_DIR_SUFFIX, BRAND_CLI_ALIAS, BRAND_SOURCE_TYPE, BRAND_SOURCE_TYPE_LEGACY, BRAND_LEGACY_CONFIG_DIRS, BRAND_GIT_IDENT, LAKE_VIEWER_GIT_IDENT, BAY_NAME, BAY_VIEWER_NAME, isBrandSourceType }
