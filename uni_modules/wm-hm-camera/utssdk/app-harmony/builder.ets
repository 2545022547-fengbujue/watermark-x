/**
 * 声明式 UI 构建函数（ArkTS 混编）
 *
 * UTS 写不了 @Builder 声明式语法，所以把要塞进 native-view 的 UI 树放在这里。
 * 参考官方 component/native-view.md 的 Harmony 示例。
 *
 * 两个关键设定，都是为了「uvue 侧能把东西叠在预览上、还能操作」：
 *
 * 1) type 用 TEXTURE 而不是 SURFACE
 *    官方原文：SURFACE 是「把绘制内容单独展示到屏幕上」，TEXTURE 是
 *    「与 XComponent 组件内容合成后展示」。SURFACE 属于独立图层，uvue 侧
 *    的水印/网格/对焦框盖不上去 —— 而实时水印正是这个 App 的核心。
 *
 * 2) hitTestBehavior 用 None
 *    XComponent 默认会吃掉落在自己身上的触摸，uvue 的 cam-box 就收不到
 *    touchstart/touchmove，双指变焦直接失效。设成 None 表示自身不参与命中测试，
 *    手势继续往下传，由 uvue 侧统一处理（变焦、点击、倒计时都在那边）。
 *    相机预览本身不需要触摸，让出去没有副作用。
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
		.hitTestBehavior(HitTestMode.None)
}

/**
 * 设置 surface 的显示矩形。
 *
 * 为什么放在这个文件而不是 UTS 里：`SurfaceRect` 是 ArkUI 的全局接口类型，
 * UTS 侧写对象字面量会被编译成 UTSJSONObject，ArkTS 在类型检查时直接拒绝
 * （Argument of type 'UTSJSONObject' is not assignable to parameter of type 'SurfaceRect'）。
 * 在 ArkTS 文件里构造就没有这层转换，参数摊平成 4 个 number 传进来。
 */
export function applySurfaceRect(controller: XComponentController, x: number, y: number, w: number, h: number): void {
	controller.setXComponentSurfaceRect({
		offsetX: x,
		offsetY: y,
		surfaceWidth: w,
		surfaceHeight: h
	})
}

/**
 * 锁住 surface 方向。
 * 官方预览文档的示例里有这一步：不锁定时屏幕旋转会让 surface 跟着转，
 * 而我们的横握是自己在页面层处理的（预览内容不跟着系统转），锁住才不打架。
 */
export function lockSurfaceRotation(controller: XComponentController): void {
	controller.setXComponentSurfaceRotation({ lock: true })
}


