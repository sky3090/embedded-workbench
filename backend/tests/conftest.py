import os
import tempfile

# 测试用独立数据目录和模拟 agent，必须在导入 app 之前设置
os.environ["WB_DATA_DIR"] = tempfile.mkdtemp(prefix="wb-test-")
os.environ["WB_AGENT_MODE"] = "mock"
os.environ["WB_ENV_FILE"] = os.path.join(os.environ["WB_DATA_DIR"], "none.env")
os.environ.pop("WB_TOKEN", None)
