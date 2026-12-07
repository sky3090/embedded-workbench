import { lazy, type ComponentType, type LazyExoticComponent, type ReactNode } from "react";

export interface Topic {
  key: string;
  stage: string;
  title: string;
  summary: string;
  points: ReactNode[];
  diagram?: LazyExoticComponent<ComponentType>;
}

/** 学习路线。每个知识点对应的「我的代码」位置在页面上自己填（存在本机数据库），可以跳到源码浏览。 */
export const TOPICS: Topic[] = [
  {
    key: "clarke-park",
    stage: "基础",
    title: "坐标变换：Clarke / Park",
    summary: "把三相交流量变成旋转坐标系下的直流量，FOC 才能用 PI 控制。",
    points: [
      "Clarke（等幅值）：iα = ia，iβ = (ib − ic)/√3。三相平衡时只需要两相电流。",
      "Park：id = iα·cosθ + iβ·sinθ，iq = −iα·sinθ + iβ·cosθ。θ 是转子电角度，稳态下 id、iq 是直流。",
      "表贴式电机 id = 0 控制：电流全部给 q 轴，转矩 T = 1.5·p·ψf·iq（等幅值变换带 1.5 系数）。",
      "角度误差 Δθ 会让电流漏到 d 轴，转矩按 cos(Δθ) 打折——编码器零位、角度外推不准都会造成这个问题。",
    ],
    diagram: lazy(() => import("./ClarkePark")),
  },
  {
    key: "svpwm",
    stage: "基础",
    title: "SVPWM 空间矢量调制",
    summary: "用 6 个有效矢量和 2 个零矢量合成任意方向的电压矢量，母线利用率比 SPWM 高 15.5%。",
    points: [
      "线性区最大相电压幅值 Vdc/√3（内切圆），SPWM 只有 Vdc/2。",
      "按扇区：T1 = m·Ts·sin(60°−α)，T2 = m·Ts·sin(α)，T0 = Ts − T1 − T2；七段式把零矢量平分在两端和中间。",
      "等价做法：最大值最小值法（零序注入）——三相电压减去 (max+min)/2。代码更短，不用判扇区，很多工程用的就是这个。",
      "过调制（m > 1）：T1 + T2 > Ts，需要缩放；输出电压出现谐波，最大占空比贴近 100%，下桥采样窗口消失。",
    ],
    diagram: lazy(() => import("./Svpwm")),
  },
  {
    key: "deadtime-sampling",
    stage: "基础",
    title: "死区与电流采样窗口",
    summary: "死区防止上下管直通；下桥电阻采样只能在下管导通、信号稳定之后进行。",
    points: [
      "中心对齐 PWM 在计数谷底三相下管同时导通，是三电阻采样的最佳时刻（常用一个比较通道在谷底触发 ADC）。",
      "下管开通到采样点的时间 = (1−d)·Ts/2 − 死区，必须大于采样放大器的建立时间。",
      "占空比越大窗口越小：示例参数下 95% 时只剩约 0.95 µs，而运放建立估计要 3~5 µs。",
      "死区还会造成电压误差（死区补偿）和零电流附近的电流畸变。",
    ],
    diagram: lazy(() => import("./Deadtime")),
  },
  {
    key: "current-pi",
    stage: "电流环",
    title: "电流环 PI 整定",
    summary: "零极点对消 + 按延时选带宽，是最常用的电流环整定方法。",
    points: [
      "对象 G(s) = 1/(Ls+R)，PI 写成 Kp·(1 + ki/s)，取 ki = R/L 抵消电气极点。",
      "对消后开环 ωc/s·e^(−sTd)：Kp = L·ωc 直接决定带宽，相位裕度 = 90° − ωc·Td。",
      "示例整定：Kp = L/(6·Ts)，即 ωc = fs/6 rad/s（20 kHz 时约 530 Hz），Td = 1.5·Ts 时相位裕度约 76°。",
      "d、q 轴耦合（ωe·L·i）高速时明显，需要前馈解耦；电压饱和时积分要抗饱和。",
    ],
    diagram: lazy(() => import("./CurrentPi")),
  },
  {
    key: "encoder-angle",
    stage: "电流环",
    title: "编码器与电角度",
    summary: "电角度 = 机械角度 × 极对数 − 零位；更新率和延时直接影响电流环。",
    points: [
      "电角度误差会转成 d 轴电流和转矩损失（见坐标变换的 Δθ 滑块）。",
      "例如电角度 10 kHz 更新、电流环 20 kHz，靠 200 µs 外推补偿；626 Hz 电频率下 50 µs 偏差 ≈ 11°。",
      "零位标定：注入 d 轴电流把转子拉到 d 轴，读编码器值。",
    ],
  },
  {
    key: "speed-pos",
    stage: "外环",
    title: "速度环与位置环",
    summary: "级联结构：位置 P → 速度 PI → 电流环，外环带宽一般是内环的 1/5~1/10。",
    points: [
      "速度环按惯量 J/Kt 和阻尼因子整定（例如 delta = 8）。",
      "速度前馈 vff、加速度前馈 aff 减小跟随误差。",
      "速度观测：PLL 比直接差分平滑，延时更可控。",
    ],
  },
  {
    key: "identification",
    stage: "外环",
    title: "参数辨识",
    summary: "上电自动测 R、L、极对数、电角度零位、转矩常数。",
    points: [
      "R：注入直流电压，测稳态电流。",
      "L：注入高频电压或电压阶跃，测电流响应斜率。",
      "极对数：给定电角度转一圈，看编码器转了多少机械角。",
    ],
  },
  {
    key: "fw-mtpa",
    stage: "进阶",
    title: "弱磁与 MTPA",
    summary: "电压到顶后注入负 id 继续升速；凸极电机用 MTPA 让单位电流出最大转矩。",
    points: [
      "电压圆：√(ud²+uq²) ≤ Vmax，速度越高圆越小。",
      "弱磁：电压饱和时积分出负 id 指令。",
      "MTPA 对表贴电机（Ld = Lq）就是 id = 0。",
    ],
  },
  {
    key: "sensorless",
    stage: "进阶",
    title: "无感控制：SMO / HFI",
    summary: "中高速用反电势观测器（SMO、Luenberger），零低速用高频注入。",
    points: ["反电势正比于转速，低速信噪比差。", "高频注入利用凸极性，表贴电机效果差。", "关节模组一般有编码器，无感更多用于故障降级。"],
  },
];
