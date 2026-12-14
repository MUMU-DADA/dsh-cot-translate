/**
 * 双语面板样式：运行时注入一个 <style>，随插件卸载移除。
 *
 * 版式：每行两列（左原文 / 右译文），行悬停时整行高亮 —— 高亮由 CSS 的
 * `.cotx-bi-row:hover` 完成，左右两栏天然同时亮，不需要 JS 联动。
 * 窄容器下退化为上下堆叠。
 *
 * 只用 shell 已有的 `--dsw-*` 变量取色，跟随明暗主题。
 */

const STYLE_ATTR = 'data-cot-translate-styles'

const CSS = `
/* 面板就位后隐藏 shell 原来的纯文本渲染，避免同一段思考显示两遍。 */
[data-cot-bilingual] > :not([data-cot-panel]) {
  display: none !important;
}

.cotx-bi {
  container-type: inline-size;
  display: block;
  margin: 2px 0 4px;
}

.cotx-bi-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 8px 6px;
}

.cotx-bi-tabs {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, .25));
  border-radius: 6px;
  overflow: hidden;
}

.cotx-bi-tab {
  padding: 2px 8px;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, inherit);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
}

.cotx-bi-tab:hover {
  color: var(--dsw-alias-label-primary, inherit);
}

.cotx-bi-tab.is-active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 16%, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-weight: 600;
}

.cotx-bi-copy {
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, .25));
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, inherit);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}

.cotx-bi-copy:hover {
  background: var(--dsw-alias-bg-l2, rgba(127, 127, 127, .12));
  color: var(--dsw-alias-label-primary, inherit);
}

.cotx-bi[data-cot-view='dst'] .cotx-bi-head,
.cotx-bi[data-cot-view='src'] .cotx-bi-head {
  display: none;
}

.cotx-bi[data-cot-view='dst'] .cotx-bi-row,
.cotx-bi[data-cot-view='src'] .cotx-bi-row {
  grid-template-columns: minmax(0, 1fr);
}

.cotx-bi[data-cot-view='dst'] .cotx-bi-src {
  display: none;
}

.cotx-bi[data-cot-view='src'] .cotx-bi-dst {
  display: none;
}

.cotx-bi-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  column-gap: 16px;
  padding: 0 8px 4px;
  color: var(--dsw-alias-label-tertiary, inherit);
  font-size: 11px;
  line-height: 16px;
  letter-spacing: .04em;
}

.cotx-bi-rows {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cotx-bi-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  column-gap: 16px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-md, 8px);
  transition: background-color .12s ease;
}

/* 悬停/键盘聚焦：整行（左右两栏）一起高亮，这就是“两边对照”。 */
.cotx-bi-row:hover,
.cotx-bi-row:focus-within {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .1));
}

.cotx-bi-cell {
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  white-space: pre-wrap;
  word-break: break-word;
}

.cotx-bi-src {
  color: var(--dsw-alias-label-secondary, inherit);
}

.cotx-bi-dst {
  color: var(--dsw-alias-label-primary, inherit);
}

.cotx-bi-dst[data-cot-state='loading'],
.cotx-bi-dst[data-cot-state='failed'],
.cotx-bi-dst[data-cot-state='technical'],
.cotx-bi-dst[data-cot-state='same-language'] {
  color: var(--dsw-alias-label-tertiary, inherit);
  font-size: 12px;
}

.cotx-bi-retry {
  margin-left: 8px;
  padding: 1px 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.35));
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
}

.cotx-bi-retry:hover {
  background: var(--dsw-alias-bg-l2, rgba(127, 127, 127, 0.14));
  color: var(--dsw-alias-label-primary, inherit);
}

.cotx-bi-inline-code,
.cotx-bi-link {
  font-family: var(--dsw-font-markdown-code-block-small, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  padding: 0 3px;
  border-radius: 4px;
  background: var(--dsw-alias-markdown-code-block, rgba(127, 127, 127, .12));
  word-break: break-all;
}

.cotx-bi-link {
  color: var(--dsw-alias-state-business-primary, inherit);
  background: none;
  padding: 0;
}

.cotx-bi-code {
  margin: 2px 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-markdown-code-block, rgba(127, 127, 127, .12));
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 18px;
  white-space: pre-wrap;
  overflow-x: auto;
}

.cotx-bi-note {
  padding: 4px 8px 0;
  color: var(--dsw-alias-label-tertiary, inherit);
  font-size: 11px;
  line-height: 16px;
}

@container (max-width: 520px) {
  .cotx-bi-head {
    display: none;
  }
  .cotx-bi-row {
    grid-template-columns: minmax(0, 1fr);
    row-gap: 4px;
  }
  .cotx-bi-src {
    font-size: 12px;
    color: var(--dsw-alias-label-tertiary, inherit);
  }
}

/* ── 设置页（settings.section）──────────────────────────────── */

.cotx-set {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 680px;
  padding: 4px 0 24px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary, inherit);
}

.cotx-set-footer {
  margin-top: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, inherit);
}

.cotx-set-footer-sub {
  opacity: 0.9;
}

.cotx-set-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.cotx-set-intro {
  margin: 0;
  color: var(--dsw-alias-label-secondary, inherit);
}

.cotx-set-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: 10px;
}

.cotx-set-label {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.cotx-set-hint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, inherit);
}

.cotx-set-switch {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.cotx-set-switch input {
  width: 18px;
  height: 18px;
  accent-color: var(--dsw-alias-state-business-primary, #4d6bfe);
  cursor: pointer;
}

.cotx-set-segmented {
  display: inline-flex;
  flex-shrink: 0;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: 8px;
  overflow: hidden;
}

.cotx-set-seg {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary, inherit);
}

.cotx-set-seg input {
  display: none;
}

.cotx-set-seg.is-active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 18%, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-weight: 600;
}

.cotx-set-input {
  width: 110px;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: 8px;
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 13px;
}

.cotx-set-select {
  min-width: 180px;
  max-width: 240px;
  flex-shrink: 0;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: 8px;
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 13px;
}

.cotx-set-models {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cotx-set-model {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: 10px;
}

.cotx-set-model-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.cotx-set-model-name {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-weight: 600;
}

.cotx-set-badge {
  padding: 0 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 16%, transparent);
  color: var(--dsw-alias-state-business-primary, #4d6bfe);
  font-size: 11px;
  font-weight: 500;
  line-height: 18px;
  white-space: nowrap;
}

.cotx-set-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.cotx-set-btn {
  padding: 5px 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-size: 13px;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}

.cotx-set-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
}

.cotx-set-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.cotx-set-btn-danger {
  color: var(--dsw-alias-state-error-primary, var(--dsw-alias-state-error, #d93f3f));
}

.cotx-set-progress {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  width: 100%;
}

.cotx-set-setup-progress {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 24%, transparent);
}

.cotx-set-progress-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cotx-set-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
}

.cotx-set-progress-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.cotx-set-btn-sm {
  padding: 2px 8px;
  font-size: 11px;
  line-height: 16px;
}

.cotx-set-bar-track {
  position: relative;
  flex: 1;
  min-width: 96px;
  height: 8px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  overflow: hidden;
}

.cotx-set-bar {
  height: 100%;
  min-width: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, #4d6bfe);
  transition: width 0.25s ease;
}

.cotx-set-bar.is-indeterminate {
  position: absolute;
  top: 0;
  left: 0;
  width: 35%;
  animation: cotx-progress-slide 1.2s ease-in-out infinite;
}

@keyframes cotx-progress-slide {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(300%);
  }
}

.cotx-set-progress-text {
  white-space: nowrap;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

.cotx-set-ok {
  font-size: 12px;
  color: var(--dsw-alias-state-success-primary, var(--dsw-alias-state-success, #2e9e5b));
}

.cotx-set-bad {
  font-size: 12px;
  color: var(--dsw-alias-state-error-primary, var(--dsw-alias-state-error, #d93f3f));
}

.cotx-set-banner {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 45%, transparent);
  border-radius: 10px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 10%, transparent);
}

.cotx-set-banner-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.cotx-set-banner-title {
  font-weight: 600;
  font-size: 13px;
}

.cotx-set-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 12px;
}

.cotx-set-btn-primary {
  background: var(--dsw-alias-state-business-primary, #4d6bfe);
  border-color: var(--dsw-alias-state-business-primary, #4d6bfe);
  color: var(--dsw-alias-label-on-color, #fff);
  font-weight: 500;
}

.cotx-set-btn-primary:hover:not(:disabled) {
  opacity: 0.9;
  background: var(--dsw-alias-state-business-primary, #4d6bfe);
}

.cotx-set-input-wide {
  width: 240px;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: 8px;
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 12px;
}

.cotx-set-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  word-break: break-all;
}

.cotx-set-runtime-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: 10px;
}

.cotx-set-runtime-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.cotx-set-runtime-path-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
`

/**
 * 注入样式表；重复调用不会重复插入。
 * @returns 移除本次注入的 disposer（已有样式表时为空操作）。
 */
export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  if (document.querySelector(`style[${STYLE_ATTR}]`) !== null) return () => {}
  const tag = document.createElement('style')
  tag.setAttribute(STYLE_ATTR, '1')
  tag.textContent = CSS
  document.head.appendChild(tag)
  return () => {
    tag.remove()
  }
}
