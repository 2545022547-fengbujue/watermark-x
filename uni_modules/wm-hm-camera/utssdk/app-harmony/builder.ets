/**
 * 声明式 UI 构建函数（ArkTS 混编）
 *
 * UTS 写不了 @Builder 声明式语法，所以把要塞进 native-view 的 UI 树放在这里。
 * 参考官方 component/native-view.md 的 Harmony 示例。
 *
 * 类型必须是 TEXTURE，不能是 SURFACE：
 *   官方说明 SURFACE 是「把绘制内容单独展示到屏幕上」，与下方内容合成，
 *   属于独立图层，uvue 侧的水印/网格/对焦框盖不上去；
 *   TEXTURE 才是「与 XComponent 组件内容合成后展示」，能作为纹理节点参与
 *   ArkUI 的合成流程，被上层 ArkUI 组件遮盖。
 * 水印相机的核心就是预览上实时叠加水印，所以这里只能用 TEXTURE。
 */

/** 交给声明式构建函数的参数 */
export interface HmCamOptions {
	/** 由 UTS 侧创建并持有，两边共享同一个对象，便于 UTS 直接读 surfaceId */
	controller: XComponentController
}

@Builder
export function buildCameraView(options: HmCamOptions) {
	XComponent({ id: 'hmcam', type: XComponentType.TEXTURE, controller: options.controller })
		.width('100%')
		.height('100%')
}
