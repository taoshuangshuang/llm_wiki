/**
 * macOS 融合式标题栏的拖拽层。
 *
 * 原生窗口采用 `titleBarStyle: "Overlay"` 且隐藏标题文案，红黄绿按钮由系统绘制在
 * 左上角；这里只负责铺一条与主题同色的顶栏，并在红绿灯右侧提供真实可拖拽区域，
 * 同时由 CSS 给 `#root` 预留同等高度的顶部内边距，避免业务内容被按钮遮挡。
 */
export function MacTitlebar() {
  return (
    <div className="macos-titlebar" aria-hidden="true">
      <div className="macos-titlebar-drag" data-tauri-drag-region />
    </div>
  )
}
