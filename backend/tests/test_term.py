"""远程终端：模拟控制台、串口（pyserial 的 loop://）、RTT（模拟硬件后端）、TCP 回环。"""
import base64
import socket
import threading
import time

from fastapi.testclient import TestClient

from app.main import app
from app.routers.term import unescape


def wait_text(c, sid, needle, timeout=3.0, after=0):
    """拉取会话输出直到出现 needle，返回 (全部收到的文本, 最后序号)。"""
    buf = b""
    t0 = time.time()
    while time.time() - t0 < timeout:
        r = c.get(f"/api/term/sessions/{sid}/data", params={"after": after}).json()
        for ch in r["chunks"]:
            if ch["dir"] == "rx":
                buf += base64.b64decode(ch["b64"])
        after = r["seq"]
        if needle.encode() in buf:
            return buf.decode("utf-8", "replace"), after
        time.sleep(0.05)
    raise AssertionError(f"没等到 {needle!r}，收到：{buf[-400:]!r}")


def test_unescape():
    assert unescape(r"reset\r\n") == "reset\r\n"
    assert unescape(r"\x03\e[A\\n") == "\x03\x1b[A\\n"


def test_sim_console_and_log():
    with TestClient(app) as c:
        st = c.post("/api/term/sessions", json={"kind": "sim", "name": "dbg"}).json()
        sid = st["id"]
        assert st["state"] == "open" and st["log"].endswith(".log")
        _, seq = wait_text(c, sid, "demo>")
        assert c.post(f"/api/term/sessions/{sid}/send", json={"text": "ver", "eol": "\r"}).json()["bytes"] == 4
        text, seq = wait_text(c, sid, "v1.2.3.0", after=seq)
        assert "ver\r\n" in text   # 设备回显
        # 按键直通：Tab 补全 + Ctrl-C
        c.post(f"/api/term/sessions/{sid}/send", json={"b64": base64.b64encode(b"sta\t").decode()})
        wait_text(c, sid, "status ", after=seq)
        # 转义 + GBK 输出
        c.post(f"/api/term/sessions/{sid}/send", json={"text": r"gbk\r", "escapes": True})
        r = c.get(f"/api/term/sessions/{sid}/data", params={"after": 0}).json()
        assert any(ch["dir"] == "tx" for ch in r["chunks"])
        time.sleep(0.2)
        name = st["log"]
        assert c.delete(f"/api/term/logs/{name}").status_code == 409   # 还在记录
        c.delete(f"/api/term/sessions/{sid}")
        log = c.get(f"/api/term/logs/{name}").text
        assert ">> 'ver'" in log and "v1.2.3.0" in log and "\x1b[" not in log   # 日志去掉了 ANSI
        assert "零漂校准" not in log   # 会话编码是 utf-8，GBK 内容在日志里是替换字符（页面可以选 GBK 看）


def test_serial_loop_and_control():
    with TestClient(app) as c:
        r = c.post("/api/term/sessions", json={"kind": "serial", "port": "loop://", "baud": 921600, "record": False})
        assert r.status_code == 201, r.text
        sid = r.json()["id"]
        assert c.post("/api/term/sessions", json={"kind": "serial", "port": "loop://"}).status_code == 422   # 重复打开
        c.post(f"/api/term/sessions/{sid}/send", json={"text": "AA 55 0x01,02", "hex": True})
        r = None
        for _ in range(40):
            r = c.get(f"/api/term/sessions/{sid}/data").json()
            rx = b"".join(base64.b64decode(ch["b64"]) for ch in r["chunks"] if ch["dir"] == "rx")
            if len(rx) >= 4:
                break
            time.sleep(0.05)
        assert rx == bytes([0xAA, 0x55, 0x01, 0x02])
        assert c.post(f"/api/term/sessions/{sid}/control", json={"dtr": False}).json()["dtr"] is False
        st = c.get(f"/api/term/sessions/{sid}").json()
        assert st["tx_bytes"] == 4 and st["rx_bytes"] == 4 and st["log"] == ""
        assert c.post(f"/api/term/sessions/{sid}/send", json={"text": "zz", "hex": True}).status_code == 422
        c.delete(f"/api/term/sessions/{sid}")
        assert c.post("/api/term/sessions", json={"kind": "serial", "port": "/dev/does-not-exist"}).status_code == 422


def test_rtt_shared_with_agent():
    from app.hardware.service import hardware
    from app.models import Project

    with TestClient(app) as c:
        pid = c.post("/api/projects", json={"name": "rtt-sim", "hw_backend": "sim"}).json()["id"]
        chans = c.get("/api/term/rtt-channels", params={"project_id": pid}).json()
        assert [ch["index"] for ch in chans] == [0, 1]
        sid = c.post("/api/term/sessions", json={"kind": "rtt", "project_id": pid, "rtt_channel": 0}).json()["id"]
        _, seq = wait_text(c, sid, "console=RTT")
        # agent 同时读：终端读到的通道 0 数据 agent 也能拿到
        hw = hardware.get(Project(id=pid, name="rtt-sim", hw_backend="sim"))
        assert "console=RTT" in hw.rtt_read()
        c.post(f"/api/term/sessions/{sid}/send", json={"text": "help", "eol": "\r\n"})
        wait_text(c, sid, "jitter", after=seq)
        # 通道 1：J-Scope 二进制帧（16 字节一帧）
        sid1 = c.post("/api/term/sessions", json={"kind": "rtt", "project_id": pid, "rtt_channel": 1, "record": False}).json()["id"]
        time.sleep(0.3)
        rx = b"".join(base64.b64decode(ch["b64"]) for ch in c.get(f"/api/term/sessions/{sid1}/data").json()["chunks"] if ch["dir"] == "rx")
        assert len(rx) >= 16 and len(rx) % 16 == 0
        assert c.post("/api/term/sessions", json={"kind": "rtt", "project_id": pid, "rtt_channel": 1}).status_code == 422
        c.delete(f"/api/term/sessions/{sid}")
        c.delete(f"/api/term/sessions/{sid1}")


def test_tcp_echo():
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]

    def echo():
        conn, _ = srv.accept()
        conn.sendall(b"hello from tcp\r\n")
        while data := conn.recv(1024):
            conn.sendall(data.upper())
        conn.close()

    threading.Thread(target=echo, daemon=True).start()
    with TestClient(app) as c:
        sid = c.post("/api/term/sessions", json={"kind": "tcp", "host": "127.0.0.1", "tcp_port": port, "reconnect": False}).json()["id"]
        _, seq = wait_text(c, sid, "hello from tcp")
        c.post(f"/api/term/sessions/{sid}/send", json={"text": "abc", "eol": "\n"})
        wait_text(c, sid, "ABC", after=seq)
        c.delete(f"/api/term/sessions/{sid}")
    srv.close()
