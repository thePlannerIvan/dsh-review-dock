/**
 * 路径包含性门禁公开入口 —— 直接委托给与 `planners-review-core` 字节一致的共享接缝内核
 * (`lib/seam-core.js`)，保留既有导出签名供宿主与测试套件复用。
 */
export {
  admitWrite,
  canRead,
  canWrite,
  inside,
  landingOf,
  lexicalTarget,
  realLanding,
  statusForReason,
} from './seam-core.js'
