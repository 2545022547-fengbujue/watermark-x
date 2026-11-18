/**
 * 声明式 UI 构建函数（ArkTS 混编）
 *
 * UTS 写不了 @Builder 声明式语法，所以把要塞进 native-view 的 UI 树放在这里。
 * 参考官方 component/native-view.md 的 Harmony 示例。
 *
 * 这一版只放 XComponent 作为相机预览的承载面：
 * Camera Kit 需要一个 surfaceId 才能把预览流渲染出来，而 surfaceId 只能由
 * XComponent 提供（onLoad 之后才有值，取早了是空串）。
 */

/** 交给声明式构建函数的参数 */
export interface HmCamOptions {
	/** 由 UTS 侧创建并持有，两边共享同一个对象，便于 UTS 直接读 surfaceId */
	controller: XComponentController
}

@Builder
export function buildCameraView(options: HmCamOptions) {
	XComponent({ id: 'hmcam', type: 'surface', controller: options.controller })
		.width('100%')
		.height('100%')
}
