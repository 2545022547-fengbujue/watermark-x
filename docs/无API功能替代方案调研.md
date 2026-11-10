# 无官方 API 功能的替代方案调研（对焦/曝光/音量键）

> 2026-11-10 建立。针对优化路线.md 遗憾清单中的三项「无官方 API」功能，
> 按用户要求不做「没有 API 就放弃」的结论，逐项分析替代路径并给出实现方案。
> 全部结论基于本机 5.34.2026102909 离线 SDK 实测反汇编（javap），非推测。

## 一、相机组件底层架构（全局逻辑链，先看这个）

软件取景 `<camera>` 组件在框架内的真实实现（`SDK/libs/uni-camera-release.aar`，javap 实证）：

```
页面 <camera id="cam">            （uvue 模板）
  └─ uni.getElementById("cam")    （官方 API，返回页面元素）
      └─ uts.sdk.modules.DCloudUniCamera.UniCameraElement   ← public getCameraImpl()！
          └─ CameraImpl（public class，5.34 无混淆、字段名稳定）
              ├─ androidx.camera.core.Camera camera            （private，反射可取）
              │    ├─ getCameraControl() → setZoomRatio / startFocusAndMetering / setExposureCompensationIndex
              │    └─ getCameraInfo()    → ExposureState（曝光范围/步长/当前值）
              ├─ androidx.camera.view.PreviewView previewView  （private，反射可取）
              │    └─ getMeteringPointFactory() → 点击坐标 → MeteringPoint（自带裁剪映射）
              └─ setZoom(float) / getCurrentZoom()             （public，官方 setZoom 已封装）
```

关键事实：

1. **组件底层是 CameraX 1.4.1**（uniappx/build.gradle 实证），CameraX 的对焦/曝光
   能力是完整存在的，只是没暴露成 JS API。
2. `UniCameraElement.getCameraImpl()` 是 **public 方法**——从 UTS 插件可达，
   不用碰框架内部结构。
3. CameraImpl 的 `camera` / `previewView` 是 private，但**类和字段名均未混淆**
   （release aar 直接可读；本地包与云包均无 R8，11-08 已实证）→ 字段反射稳定。
4. uni-camera aar 在 SDK/libs 目录，**天然在 UTS 插件编译 classpath 上**
   （exifinterface 当年要注入正是因为它不在任何 SDK aar 里，camera aar 在）。
   反射路径下 androidx.camera 类**完全不需要进插件编译期**，零打包改动。
5. 取值链路失效的兜底：任何一环拿不到（版本升级改名/结构变化）→ 回调 ok=false →
   JS 侧隐藏对焦/曝光 UI，行为退化为现状。**永不崩溃、永不阻断拍照**。

## 二、点击对焦：可行，反射链 2 层

**目标**：点取景区任意位置 → 对焦框出现 → CameraX 对焦+测光 → 1.5s 渐隐（与路线文档交互设计一致）。

**实现方案**（新 UTS 函数 `focusAt(x, y, callback)`，放 wm-amap-location 插件）：

1. 页面侧：`@tap` 拿 clientX/clientY，用 `cam-box` 元素的 `getBoundingClientRect()`
   换算成取景框内局部坐标（camera 元素与 cam-box 完全重合，previewView 坐标=局部坐标）。
2. 插件侧（全反射，无需编译期 CameraX 依赖）：
   - `uni.getElementById("cam") as UniCameraElement` → `getCameraImpl()`；
   - 反射取 `camera` 字段 → `getCameraControl()`；
   - 反射取 `previewView` 字段 → `getMeteringPointFactory().createPoint(x, y)` 得 MeteringPoint；
   - 反射构造 `FocusMeteringAction.Builder(point).setAutoCancelDuration(2, SECONDS).build()`
     → `cameraControl.startFocusAndMetering(action)`；
   - 回调 focusResult { ok, msg }。失败回调只影响 UI 提示。
3. UI：取景区绘制对焦框（自绘 view，同网格线做法），1.5s 渐隐。
   autoCancel 2s 由 CameraX 自动恢复连续对焦。

**风险与评级**：
- 反射链对 SDK 版本敏感（字段名 `camera`/`previewView`）——本地与云端锁同一 SDK
  版本，5.34 内稳定；uni-app x 升级时按遗憾清单规则核对（风险：低）。
- 对焦环形动画自绘 view，无 API 依赖（风险：无）。
- tap 与双指捏合互扰：uni tap 事件单指且无位移才触发，捏合不产生 tap（风险：低）。

**工作量**：插件函数 ~80 行 + 页面 ~60 行，半天内。

## 三、曝光补偿：可行，与对焦同一条反射链

**目标**：对焦框旁竖向滑条，范围取自设备真实能力，限制在 min/max 内（路线文档设计）。

**实现方案**（`getExposureInfo(callback)` + `setExposure(index, callback)`）：

1. `camera.getCameraInfo().getExposureState()`（反射）→
   `getExposureCompensationRange()`（android.util.Range\<Integer\>，取 lower/upper）、
   `getExposureCompensationStep()`（Rational，转倍数 ev = index × step）、当前 index。
2. 回调给页面 `{ ok, min, max, step, current }`；页面渲染竖向滑条（slider 组件，
   取景框右侧），范围 clamp 在 min/max。
3. 设置：`cameraControl.setExposureCompensationIndex(index)`（反射）。
4. 进度换算成 EV 显示（如 +1.5EV），实时生效，无持久化（相机默认值由系统管理）。

**风险与评级**：
- 与对焦共用反射链，同版本锁定逻辑（风险：低）。
- Range/Rational 反射取值注意 Int 装箱（`Range.getLower()` 返回 Integer→number）。
- 部分设备曝光范围只有 ±0（低端机/前置）——min==max==0 时回调后 UI 直接隐藏滑条。

**工作量**：插件 ~50 行 + 页面滑条 ~50 行，半天内。

## 四、音量键快门：可行，且完全不碰相机内部

**目标**：软件取景模式下按音量键拍照（路线文档挂待办项）。

**替代原理**：Android 按键分发顺序是 Activity.dispatchKeyEvent → DecorView →
**焦点视图的 OnKeyListener 先于系统音量处理**。给窗口塞一个 0×0 的可聚焦视图并
requestFocus，其 OnKeyListener 拦截 KEYCODE_VOLUME_UP/DOWN 返回 true，
音量就不会变化，按键转化为「快门」事件回调给页面。

**实现方案**（`enableVolumeShutter(enable, callback)`，纯 View 机制零反射）：

> 2026-11-10 勘误（A-G 七组对照实验定案）：最初实施用的正是官方通道
> （`UTSAndroid.onActivityCallback` + `UniActivityKeyEventCallback.onPreKeyDown` +
> `returnResult` 拦截），中途一度误判「app-runtime 不在插件编译 classpath」而改试
> 焦点视图——真相是本地打包脚本（pack.py）自设的 `UNI_APP_PLATFORM=android` 环境变量
> 让 uts.js 走离线 SDK 编译模式：Kotlin classpath 只认插件 libs，且 UTS 前端类型注册表
> 不识别 io.dcloud.uniappxv.runtime.* 框架内部类。**去掉该变量后官方通道完整可用**
> （SDK aar 全在 classpath，exifinterface 注入也不再必要）。教训：报错先查自己的
> 构建环境，不要归咎框架。最终定案=官方通道，另有两处 UTS 写法要点：
> ① 官方示例的子类必须显式 `constructor(){super()}`，`event` 参数是 `KeyEvent | null`；
> ② `setReturnResult` 对 r8 处理过的框架类 Kotlin 静态解析失败（javap 实证方法存在），
> 用一行反射调用绕过。
>
> **② 的机理级根因（kotlinc 最小复现 + 对照实验定案）**：app-runtime-release.aar 经
> DCloud 构建流程 r8 处理后，`UniActivityParams` 的 Kotlin @Metadata（mv=2.2.0）与
> class 方法表不一致——Kotlin 编译器按 metadata 解析成员，**该类全部自定义方法
> （getPageRoute/setResult/setReturnResult…）在 Kotlin 视角都不存在**（对照实验：
> 三个方法分别调用，kotlinc 对着 aar 单独编译全部 unresolved）；javap 按方法表看
> 所以「实测存在」。这是上游 aar 构建产物缺陷，非环境/代码问题。绕过方式：对该类
> 成员的调用一律走反射（运行时走真实方法表）；同 aar 的 UniActivityKeyEventCallback
> metadata 完整，extends/override 不受影响。

1. 插件里 `UTSAndroid.getUniActivity()` → `getWindow().getDecorView()` →
   addView 一个 0×0、focusableInTouchMode 的 View → `requestFocus()`；
   `setOnKeyListener`：ACTION_DOWN 且 keyCode 为 VOLUME_UP/VOLUME_DOWN 时
   回调 JS 并返回 true，其余按键（含返回键）一律返回 false 不拦截。
2. 页面侧：辅助行加「音量·开/关」开关（storage 持久化）；回调里调 shootInApp()。
3. 生命周期：进入软件取景且开关开 → enable；离开取景（拍照进成品页/切系统相机/
   onUnload）→ disable（removeView）；弹窗/选点页抢焦点后 `onShow` 重新 requestFocus。
4. 用堵漏口：拍照后若弹 toast/showModal 抢焦点，下次按音量键前由回调侧重新拉焦点。

**风险与评级**：
- 不涉及任何框架内部结构，只依赖公开的 View/KeyEvent 机制（风险：最低）。
- 已知边界：焦点被系统界面抢走时按键失效（表现为功能暂时不触发，无副作用）；
  部分 ROM 的音量键直通媒体会话场景（极少数）会绕过 view 分发——真机验证覆盖。
- 误触影响：只拦截音量键且仅在用户主动开启时，关闭即恢复原生音量行为。

**工作量**：插件 ~60 行 + 页面 ~40 行，半天内。

## 五、三项汇总

| 项 | 可行性 | 依赖 | 风险 | 工作量 |
|---|---|---|---|---|
| 点击对焦 | 可行 | 反射 2 个字段（camera/previewView），SDK 锁版本 | 低（全链路 feature-detect，失败自动降级） | ~0.5 天 |
| 曝光补偿 | 可行 | 同上（共用链路） | 低（±0 设备自动隐藏 UI） | ~0.5 天 |
| 音量键快门 | 可行 | 纯公开 View/KeyEvent 机制，零反射 | 最低 | ~0.5 天 |

三项都做 ≈ 1.5 天（含真机验收一轮）。与「自建 Camera2 相机栈」的二阶段选项相比：
反射方案不动相机栈、不动打包链路、失败可降级，是投入产出比最高的路径；
若未来 uni-app x 官方补了 focus/exposure API，按遗憾清单规则换回官方实现即可。

## 六、方法论备注（本轮教训）

上一轮把这三项标成「无官方 API → 挂遗憾清单」就停了，违反用户要求（不允许拿
「没有官方 API」当终态）。正确做法是本轮这样：先摸清框架内部实现（javap 反汇编
SDK aar），确认底层能力存在与否，再评估间接调用/兼容层的可行性。同样的教训
以后适用于一切「平台没暴露」类结论：**官方 API 缺失 ≠ 底层能力缺失**。
