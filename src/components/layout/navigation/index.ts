// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance
// with the License. THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND,
// EITHER EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR
// FITNESS FOR A PARTICULAR PURPOSE. See the License for the specific language governing permissions and
// limitations under the License.

// 站内跳转的进行中提示。对外只有这几个入口：
// - AppLink：站内链接；
// - beginNavigation：用 router.push / router.back 跳转前登记；
// - PageTransition：挂在根布局，地址变化时收尾；
// - PageStage / usePageStage：页面内容区在离开、到达时的表现。

export { AppLink } from "./AppLink";
export { BACK_TARGET, beginNavigation, sameLocation } from "./navigation-state";
export { LakeViewerNavItem } from "./LakeViewerNavItem";
export { NavItem, type NavIconName } from "./NavItem";
export { PageStage, StageChrome, usePageStage } from "./PageStage";
export { PageTransition } from "./PageTransition";
export { useNavigation, useNavigationPending } from "./use-navigation";
