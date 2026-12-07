import { Activity, Binary, Calculator, Cpu, Gauge, Hash, Waves } from "lucide-react";
import { Suspense, lazy, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { Card, cx } from "../components/ui";

const TOOLS: { key: string; group: string; title: string; desc: string; icon: ReactNode; C: React.LazyExoticComponent<React.ComponentType> }[] = [
  { key: "scope", group: "调试", title: "串口示波器", desc: "Web Serial 直连串口，文本 / JustFloat 协议，实时波形和统计", icon: <Waves size={16} />, C: lazy(() => import("../toolbox/ScopeTool")) },
  { key: "can", group: "计算器", title: "CAN / CAN FD 位时序", desc: "按时钟、波特率、采样点求分频和 TSEG", icon: <Activity size={16} />, C: lazy(() => import("../toolbox/CanTimingTool")) },
  { key: "pwm", group: "计算器", title: "PWM 与死区", desc: "ARR / PSC、占空比分辨率、DTG 编码、死区电压误差", icon: <Gauge size={16} />, C: lazy(() => import("../toolbox/PwmTool")) },
  { key: "adc", group: "计算器", title: "ADC 采样与电流量程", desc: "采样时间够不够、最大源阻抗、采样电阻链路量程", icon: <Cpu size={16} />, C: lazy(() => import("../toolbox/AdcTool")) },
  { key: "conv", group: "数据", title: "数据转换", desc: "数值 ⇄ 字节、大小端、IEEE 754、按位查看、Q 格式", icon: <Binary size={16} />, C: lazy(() => import("../toolbox/ConverterTool")) },
  { key: "crc", group: "数据", title: "CRC 计算", desc: "常用 CRC-8/16/32、硬件 CRC 单元、自定义查表 CRC-32", icon: <Hash size={16} />, C: lazy(() => import("../toolbox/CrcTool")) },
];

export default function Toolbox() {
  const [params, setParams] = useSearchParams();
  const tool = TOOLS.find((t) => t.key === params.get("tool")) ?? TOOLS[0];
  const groups = Array.from(new Set(TOOLS.map((t) => t.group)));
  const C = tool.C;
  return (
    <div className="flex h-full">
      <div className="flex w-[260px] shrink-0 flex-col border-r border-line bg-white">
        <div className="border-b border-line px-4 py-4">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">Assets / Toolbox</div>
          <div className="mt-1 text-lg font-bold">工具箱</div>
          <div className="mt-1 text-[11px] text-muted">全部在浏览器本地计算</div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto py-2">
          {groups.map((g) => (
            <div key={g} className="mb-2">
              <div className="px-4 py-1 text-[11px] text-muted">{g}</div>
              {TOOLS.filter((t) => t.group === g).map((t) => (
                <button
                  key={t.key}
                  onClick={() => setParams({ tool: t.key })}
                  className={cx("flex w-full items-start gap-2.5 px-4 py-2 text-left hover:bg-stone-50", t.key === tool.key && "bg-accent-soft hover:bg-accent-soft")}
                >
                  <span className={cx("mt-0.5", t.key === tool.key ? "text-accent" : "text-muted")}>{t.icon}</span>
                  <span>
                    <span className={cx("block text-[13px]", t.key === tool.key && "font-medium")}>{t.title}</span>
                    <span className="block text-[11px] leading-snug text-muted">{t.desc}</span>
                  </span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1100px] px-8 py-6">
          <div className="mb-4 flex items-center gap-2">
            <Calculator size={18} className="text-muted" />
            <h1 className="text-[22px] font-bold">{tool.title}</h1>
          </div>
          <Card className="p-5">
            <Suspense fallback={<div className="text-sm text-muted">加载中…</div>}>
              <C key={tool.key} />
            </Suspense>
          </Card>
        </div>
      </div>
    </div>
  );
}
