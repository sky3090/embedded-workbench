"""CAN 分析：用模拟节点（虚拟总线 + 通用 CiA402 EDS）端到端测试。"""
import os
import time
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app

EDS = Path(os.environ.get("WB_TEST_EDS") or Path(__file__).parent / "fixtures" / "demo_drive.eds").expanduser()


def wait(fn, ok, timeout=3.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = fn()
        if ok(v):
            return v
        time.sleep(0.05)
    raise AssertionError(v)


def test_can_sim_flow():
    with TestClient(app) as c:
        st = c.post("/api/can/open", json={"interface": "sim", "eds_path": str(EDS)}).json()
        assert st["open"] and st["sim"] and st["eds"] == EDS.name
        node = lambda: next((n for n in c.get("/api/can/status").json()["nodes"] if n["node"] == 1), {})  # noqa: E731
        assert wait(node, lambda n: n.get("nmt") == 0x7F)["nmt"] == 0x7F  # 预操作心跳

        # 启动节点需要确认
        assert c.post("/api/can/nmt", json={"node_id": 1, "cmd": 1}).status_code == 409
        assert c.post("/api/can/nmt", json={"node_id": 1, "cmd": 1, "confirm": True}).status_code == 200
        frames = wait(lambda: c.get("/api/can/frames").json()["frames"], lambda fs: any(f["id"] == 0x181 for f in fs))
        tpdo = next(f for f in frames if f["id"] == 0x181)
        assert tpdo["dec"]["kind"] == "TPDO1" and "Statusword" in tpdo["dec"]["text"]

        # SDO 读状态字
        r = c.post("/api/can/sdo", json={"node_id": 1, "index": 0x6041}).json()
        assert r["note"] == "状态：Switch on disabled", r
        # 写控制字需要确认；按 6 → 7 → 0x0F 进入 Operation enabled
        assert c.post("/api/can/sdo", json={"node_id": 1, "index": 0x6040, "value": "6"}).status_code == 409
        for v, expect in (("0x06", "Ready to switch on"), ("0x07", "Switched on"), ("0x0F", "Operation enabled")):
            assert c.post("/api/can/sdo", json={"node_id": 1, "index": 0x6040, "value": v, "confirm": True}).status_code == 200
            assert c.post("/api/can/sdo", json={"node_id": 1, "index": 0x6041}).json()["note"] == f"状态：{expect}"
        assert wait(node, lambda n: n.get("cia402") == "Operation enabled")
        # 读一个不存在的对象：返回中止码
        r = c.post("/api/can/sdo", json={"node_id": 1, "index": 0x5FFF})
        assert r.status_code == 422 and "中止" in r.json()["detail"]

        # 注入故障 → EMCY + Fault
        c.post("/api/can/sim/fault", json={"code": 0x2310})
        n = wait(node, lambda n: n.get("emcy") and n.get("cia402") == "Fault")
        assert n["emcy"][0]["code"] == 0x2310 and n["emcy"][0]["class"] == "电流"

        # 原始 RPDO 需要确认；普通报文直接发
        assert c.post("/api/can/send", json={"id": 0x201, "data": "0F 00"}).status_code == 409
        assert c.post("/api/can/send", json={"id": 0x7FF, "data": "11 22"}).status_code == 200
        assert c.post("/api/can/send", json={"id": 0x123, "data": "00" * 9}).status_code == 422  # 经典帧超 8 字节

        # 录制
        name = c.post("/api/can/record/start", json={"fmt": "asc"}).json()["file"]
        pid = c.post("/api/can/send", json={"id": 0x123, "data": "AA BB", "period_ms": 10}).json()["periodic_id"]
        time.sleep(0.3)
        c.delete(f"/api/can/periodic/{pid}")
        assert c.post("/api/can/record/stop").json()["file"] == name
        ids = {(r["id"], r["dir"]): r for r in c.get("/api/can/ids").json()}
        assert ids[(0x123, "tx")]["count"] >= 15 and 7 < ids[(0x123, "tx")]["period_ms"] < 20
        assert ids[(0x181, "rx")]["count"] > 0
        log = c.get(f"/api/can/logs/{name}")
        assert log.status_code == 200 and "181" in log.text and "123" in log.text  # 收发都录进去了
        assert c.get("/api/can/logs/../../etc/passwd").status_code == 404

        st = c.get("/api/can/status").json()
        assert st["fps"] > 0 and 0 < st["load"] < 100 and st["tx"] > 0
        assert len(c.get("/api/can/od").json()) > 50
        c.post("/api/can/close")
        assert not c.get("/api/can/status").json()["open"]


def test_replay_analysis_and_play(tmp_path):
    import can

    from app.can.session import LOGS_DIR

    # 构造一段日志：心跳 + TPDO1（状态字随时间变化）+ 一条 RPDO（风险报文）
    log = LOGS_DIR / "can_test_replay.asc"
    std = {"is_extended_id": False}  # python-can 的 Message 默认是扩展帧
    with can.Logger(str(log)) as w:
        t = 1000.0
        for k in range(50):
            w.on_message_received(can.Message(timestamp=t + k * 0.01, arbitration_id=0x181, data=bytes([0x50 if k < 25 else 0x37, 0x02, 0x08]), is_rx=True, **std))
            if k % 10 == 0:
                w.on_message_received(can.Message(timestamp=t + k * 0.01, arbitration_id=0x701, data=b"\x05", is_rx=True, **std))
        w.on_message_received(can.Message(timestamp=t + 0.6, arbitration_id=0x201, data=b"\x0f\x00", is_rx=False, **std))
    with TestClient(app) as c:
        # EDS 必须来自某个项目仓库（越权保护），先把 EDS 所在目录登记成项目
        c.post("/api/projects", json={"name": "replay-test", "local_path": str(EDS.parent)})
        r = c.post("/api/replay/load", json={"path": str(log), "eds_path": str(EDS)})
        assert r.status_code == 200, r.text
        s = r.json()
        assert s["frames"] == 56 and abs(s["duration"] - 0.6) < 1e-3 and s["tx_frames"] == 1
        ids = {(i["id"], i["dir"]): i for i in s["ids"]}
        assert abs(ids[(0x181, "rx")]["period_ms"] - 10) < 0.5
        sig = {x["key"]: x for x in c.get(f"/api/replay/{s['fid']}/signals").json()}
        sw = next(k for k, v in sig.items() if "Statusword" in v["name"])
        se = c.get(f"/api/replay/{s['fid']}/series", params={"key": sw}).json()
        assert se["v"][0] == 0x0250 and se["v"][-1] == 0x0237 and len(se["t"]) == 50
        fr = c.get(f"/api/replay/{s['fid']}/frames", params={"t": 0.25, "before": 1, "after": 1, "ids": "181"}).json()["frames"]
        assert [f["id"] for f in fr] == [0x181, 0x181] and "Switch on disabled" in fr[0]["dec"]["text"]

        # 回放到虚拟总线：另开一个监听端统计
        ch = "wb-replay-test"
        c.post("/api/can/open", json={"interface": "virtual", "channel": ch})
        listener = can.Bus(interface="virtual", channel=ch, receive_own_messages=False)
        # 含 RPDO 的回放需要确认；只放 rx（默认）时没有 RPDO，不需要
        assert c.post(f"/api/replay/{s['fid']}/play", json={"speed": 20, "include_tx": True}).status_code == 409
        r = c.post(f"/api/replay/{s['fid']}/play", json={"speed": 20})
        assert r.status_code == 200, r.text
        got = []
        t_end = time.time() + 3
        while time.time() < t_end and len(got) < 55:
            m = listener.recv(0.2)
            if m:
                got.append(m)
        st = wait(lambda: c.get("/api/replay/play/status").json(), lambda x: not x["running"])
        assert st["sent"] == 55 and len(got) == 55 and not st["error"]
        assert [m.arbitration_id for m in got[:2]] == [0x181, 0x701]
        listener.shutdown()
        c.post("/api/can/close")
        # 越权路径
        assert c.post("/api/replay/load", json={"path": "/etc/hosts"}).status_code == 403
    log.unlink()
