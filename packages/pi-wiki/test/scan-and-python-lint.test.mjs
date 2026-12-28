import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatScanReport, scanRepository } from "../src/scan.mjs";
import { saveEntry } from "../src/save.mjs";
import { lintLibraries } from "../src/lint.mjs";
import { buildSessionContext } from "../src/query.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { loadConfig } from "../src/config.mjs";
import { validateOverviewQuality } from "../src/entry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCAN_CLI = path.resolve(__dirname, "../scripts/wiki-scan.mjs");

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

test("scanRepository accurately profiles Python FastAPI + MQ + LangGraph/PromptFlow + Milvus repo and skips noisy dirs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-scan-py-"));
  const repo = path.join(tmp, "demo-py-llm");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".codegraph"), { recursive: true });

  // Noisy directories that must be ignored
  writeFile(repo, ".venv/bin/python", "#!/bin/sh\n");
  writeFile(repo, ".venv/lib/site-packages/fake.py", "print('should be ignored')\n");
  writeFile(repo, "graphify-out/noise.py", "def ignored(): pass\n");
  writeFile(repo, "src/dead_mod/__pycache__/old.cpython-312.pyc", "binary");

  // Manifests & configs
  writeFile(
    repo,
    "requirements.txt",
    [
      "fastapi==0.115.0",
      "uvicorn==0.30.0",
      "langgraph==0.3.0",
      "promptflow==1.6.0",
      "pymilvus==2.4.0",
      "rocketmq-client-python==2.0.0",
      "apscheduler==3.10.4",
      "dashscope==1.20.0",
      "pytest==8.3.0",
    ].join("\n")
  );
  writeFile(repo, "Dockerfile", "FROM python:3.12-slim\nCMD [\"python\", \"src/app.py\"]\n");
  writeFile(repo, "README.md", "");
  writeFile(
    repo,
    "config/config.yml",
    [
      "base:",
      "  milvus:",
      "    tag_collection: smart_scene_tag_system_v3",
      "  mq:",
      "    topic: SMART_SCENE_KNOWLEDGE",
      "    group: GID_DEMO_PY_LLM",
      "dev:",
      "  api_key: SECRET_DO_NOT_LEAK",
      "pro:",
      "  api_key: SECRET_PROD",
    ].join("\n")
  );

  // Entrypoint + FastAPI routes
  writeFile(
    repo,
    "src/app.py",
    [
      "from fastapi import FastAPI",
      "import uvicorn",
      "from src.api.chat import router as chat_router",
      "app = FastAPI()",
      "app.include_router(chat_router, prefix='/api')",
      "@app.get('/actuator/health')",
      "def health(): return {'status': 'UP'}",
      "if __name__ == '__main__':",
      "    uvicorn.run(app, host='0.0.0.0', port=10583)",
    ].join("\n")
  );
  writeFile(
    repo,
    "src/api/chat.py",
    [
      "from fastapi import APIRouter",
      "router = APIRouter(prefix='/rag')",
      "@router.post('/knowledge_chat')",
      "def knowledge_chat(): pass",
      "@router.post('/product_chat')",
      "def product_chat(): pass",
    ].join("\n")
  );

  // MQ router hub
  writeFile(
    repo,
    "src/mq/handler.py",
    [
      "class VocRateHandler(BaseBizHandler):",
      "    def get_supported_tags(self):",
      "        return ['voc_rate', 'KNOWLEDGE:CREATE']",
      "    def dispatch(self, msg):",
      "        bt = msg.get('businessType')",
      "        rm = msg.get('replyModel')",
      "        rt = msg.get('replyType')",
      "        return bt or rm or rt",
    ].join("\n")
  );

  // Scheduler
  writeFile(
    repo,
    "src/tasks/scheduler.py",
    [
      "from apscheduler.schedulers.background import BackgroundScheduler",
      "scheduler = BackgroundScheduler()",
      "scheduler.add_job(run_collection_task, 'interval', minutes=3)",
    ].join("\n")
  );

  // Base class family + storage/models + gateway + env switch
  writeFile(repo, "src/collectors/base.py", "class BaseCollector:\n    pass\n");
  writeFile(
    repo,
    "src/collectors/knowledge.py",
    [
      "import os",
      "class CompanyKnowledgeCollector(BaseCollector):",
      "    url = '/banniu-biz-knowledge/KnowledgeInternalAppInterfaces/listPage'",
      "    model = 'text-embedding-v4'",
      "    dim = 1024",
      "    mode = os.getenv('TEST_MODE')",
    ].join("\n")
  );
  writeFile(
    repo,
    "src/collectors/product.py",
    [
      "class ProductKnowledgeCollector(BaseCollector):",
      "    collection_name = 'bytenew_company_knowledge'",
      "    table = 'banniu_global.voc_task_queue'",
    ].join("\n")
  );

  // PromptFlow DAGs & LangGraph workflow
  writeFile(repo, "flow/voc_comment/flow.dag.yaml", "inputs: {}\n");
  writeFile(repo, "flow/voc_negative_comment/flow.dag.yaml", "inputs: {}\n");
  writeFile(
    repo,
    "flow/pg_positive/graph.py",
    "class PGPositiveWorkflow:\n    def build(self): return StateGraph(dict)\n"
  );

  // Tests (must be indexed statically, never executed)
  writeFile(repo, "tests/test_rag.py", "def test_ok(): assert True\n");
  writeFile(repo, "flow/pg_positive/tests/test_pg.py", "def test_pg(): assert True\n");

  const res = scanRepository(repo);
  assert.equal(res.ok, true);
  assert.equal(res.projectKind, "python-app");
  assert.equal(res.recommendedLayout, "single-app-2level");
  assert.equal(res.hasCodegraph, true);
  assert.equal(res.readmeStatus, "empty");
  assert.ok(res.ignoredDirsPresent.includes(".venv"));
  assert.ok(res.ignoredDirsPresent.includes("graphify-out"));
  assert.ok(res.deadPycacheDirs.includes("src/dead_mod"));

  assert.ok(res.manifests.python.detectedStack.includes("python3.12"));
  assert.ok(res.manifests.python.detectedStack.includes("fastapi"));
  assert.ok(res.manifests.python.detectedStack.includes("langgraph"));
  assert.ok(res.manifests.python.detectedStack.includes("milvus"));

  const sig = res.pythonSignals;
  assert.ok(sig.entrypoints.some((e) => e.file === "src/app.py" && e.port === 10583));
  assert.ok(sig.httpRoutes.some((r) => r.method === "GET" && r.path === "/actuator/health"));
  assert.ok(sig.httpRoutes.some((r) => r.method === "POST" && r.path === "/rag/knowledge_chat"));
  assert.ok(sig.mq.topics.includes("SMART_SCENE_KNOWLEDGE"));
  assert.ok(sig.mq.groups.includes("GID_DEMO_PY_LLM"));
  assert.ok(sig.mq.tags.includes("voc_rate"));
  assert.equal(sig.scheduledJobs.length, 1);
  assert.equal(sig.workflowFamilies.promptflowDagCount, 2);
  assert.equal(sig.workflowFamilies.langgraphCount, 1);
  assert.ok(sig.workflowFamilies.baseClassFamilies.some((f) => f.base === "BaseCollector" && f.count === 2));
  assert.ok(sig.storageAndModels.milvusCollections.includes("smart_scene_tag_system_v3"));
  assert.ok(sig.storageAndModels.milvusCollections.includes("bytenew_company_knowledge"));
  assert.ok(sig.storageAndModels.vectorDims.includes(1024));
  assert.ok(sig.storageAndModels.dbTables.includes("banniu_global.voc_task_queue"));
  assert.ok(sig.storageAndModels.llmModels.includes("text-embedding-v4"));
  assert.ok(sig.storageAndModels.gatewayPrefixes.includes("/banniu-biz-knowledge/KnowledgeInternalAppInterfaces"));
  assert.ok(sig.storageAndModels.envSwitches.includes("TEST_MODE"));
  assert.ok(sig.testSuites.some((t) => t.command.includes(".venv/bin/python -m pytest")));

  const report = formatScanReport(res);
  assert.ok(report.includes("Recommended layout: `single-app-2level`"));
  assert.ok(report.includes("DO NOT run during onboard"));
  assert.equal(report.includes("SECRET_DO_NOT_LEAK"), false, "Must never leak YAML config values/secrets");

  // CLI smoke check
  const cliOut = execFileSync(process.execPath, [SCAN_CLI, repo, "--json"], { encoding: "utf8" });
  const parsed = JSON.parse(cliOut);
  assert.equal(parsed.projectKind, "python-app");
});

test("scanRepository accurately profiles Java Maven multi-module repo with nested modules and @DubboService", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-scan-java-"));
  const repo = path.join(tmp, "demo-java-parent");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  writeFile(
    repo,
    "pom.xml",
    `<project>
      <groupId>com.bytenew.demo</groupId>
      <artifactId>demo-parent</artifactId>
      <properties><skipTests>true</skipTests></properties>
      <modules>
        <module>demo-order</module>
        <module>demo-empty-api</module>
      </modules>
    </project>`
  );
  writeFile(
    repo,
    "demo-order/pom.xml",
    `<project>
      <modules>
        <module>demo-order-interfaces</module>
        <module>demo-order-service</module>
      </modules>
    </project>`
  );
  writeFile(repo, "demo-empty-api/pom.xml", `<project><artifactId>demo-empty-api</artifactId></project>`);
  writeFile(
    repo,
    "demo-order/demo-order-interfaces/src/main/java/com/bytenew/OrderRpcService.java",
    "public interface OrderRpcService { void query(); }\n"
  );
  writeFile(
    repo,
    "demo-order/demo-order-interfaces/src/main/java/com/bytenew/LegacyInternalService.java",
    "public interface LegacyInternalService { void old(); }\n"
  );
  writeFile(
    repo,
    "demo-order/demo-order-service/src/main/java/com/bytenew/OrderRpcServiceImpl.java",
    "@DubboService\npublic class OrderRpcServiceImpl implements OrderRpcService {}\n"
  );
  writeFile(
    repo,
    "demo-order/demo-order-service/src/main/resources/application.yml",
    "spring:\n  application:\n    name: demo-order-service\nserver:\n  port: 8081\n"
  );

  const res = scanRepository(repo);
  assert.equal(res.ok, true);
  assert.equal(res.projectKind, "java-maven-multi");
  assert.equal(res.recommendedLayout, "multi-module-3level");
  assert.equal(res.manifests.maven.skipTestsDefault, true);
  assert.equal(res.manifests.maven.modules.find((m) => m.name === "demo-empty-api").isEmptyContract, true);
  assert.ok(res.javaSignals.services.some((s) => s.serviceName === "demo-order-service" && s.port === 8081));
  assert.equal(
    res.javaSignals.rpcInterfaces.find((i) => i.name === "OrderRpcService").hasDubboService,
    true
  );
  assert.equal(
    res.javaSignals.rpcInterfaces.find((i) => i.name === "LegacyInternalService").hasDubboService,
    false
  );
  assert.ok(res.javaSignals.buildCommands.some((c) => c.includes("-DskipTests=false")));
});

test("L022 module drift does not false-positive on single-app Python business-domain modules or Chinese logical labels, while catching real physical drift", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-l022-py-"));
  const globalRoot = path.join(tmp, "wiki");
  const pyRepo = path.join(tmp, "bytenew-llm");
  const cnRepo = path.join(tmp, "bytenew-biztable");
  const slashRepo = path.join(tmp, "bytenew-ka");
  fs.mkdirSync(globalRoot, { recursive: true });

  // 1. Single-app Python repo using business-domain logical modules
  fs.mkdirSync(path.join(pyRepo, ".git"), { recursive: true });
  writeFile(pyRepo, "requirements.txt", "fastapi\n");
  writeFile(pyRepo, "app.py", "app = None\n");
  writeFile(pyRepo, "flow/voc_comment/main.py", "pass\n");
  writeFile(pyRepo, "mq/consumer.py", "pass\n");

  saveEntry(
    {
      title: "bytenew-llm",
      type: "overview",
      scope: "repo:bytenew-llm",
      role: "primary",
      localPath: pyRepo,
      modules: ["reply-generation", "sentiment-tagging", "mq-dispatch"],
      paths: ["app.py", "flow/**", "mq/**"],
      summary: "Python LLM service",
      tags: ["python", "llm"],
      body: "## 职责与边界\nLLM 服务。\n",
    },
    { cwd: pyRepo, config: { globalRoot } }
  );

  // 2. Maven repo using Chinese logical module labels
  fs.mkdirSync(path.join(cnRepo, ".git"), { recursive: true });
  writeFile(cnRepo, "pom.xml", "<project><modules><module>biztable-core</module></modules></project>");
  fs.mkdirSync(path.join(cnRepo, "biztable-core"), { recursive: true });

  saveEntry(
    {
      title: "bytenew-biztable",
      type: "overview",
      scope: "repo:bytenew-biztable",
      role: "dependency",
      localPath: cnRepo,
      modules: ["契约与HTTP接入", "内容核心服务"],
      summary: "工单系统",
      tags: ["biztable"],
      body: "## 职责与边界\n工单。\n",
    },
    { cwd: cnRepo, config: { globalRoot } }
  );

  // 3. Python repo that explicitly writes slash directory paths in modules (one deleted) -> MUST still flag L022!
  fs.mkdirSync(path.join(slashRepo, ".git"), { recursive: true });
  writeFile(slashRepo, "requirements.txt", "fastapi\n");
  writeFile(slashRepo, "src/api/routes.py", "pass\n");

  saveEntry(
    {
      title: "bytenew-ka",
      type: "overview",
      scope: "repo:bytenew-ka",
      role: "primary",
      localPath: slashRepo,
      modules: ["src/api", "src/deleted_layer"],
      summary: "KA service",
      tags: ["python"],
      body: "## 职责与边界\nKA。\n",
    },
    { cwd: slashRepo, config: { globalRoot } }
  );

  const lint = lintLibraries({ cwd: pyRepo, config: { globalRoot } }, { fix: false });
  const modDrifts = lint.issues.filter((i) => i.rule === "L022" && i.driftKind === "module");

  assert.equal(
    modDrifts.filter((d) => d.path === "repos/bytenew-llm/_overview.md").length,
    0,
    "Single-app Python logical domain modules must not false-positive L022"
  );
  assert.equal(
    modDrifts.filter((d) => d.path === "repos/bytenew-biztable/_overview.md").length,
    0,
    "Chinese logical module labels must not false-positive L022"
  );
  assert.equal(
    modDrifts.filter((d) => d.path === "repos/bytenew-ka/_overview.md" && d.driftRef === "src/deleted_layer").length,
    1,
    "Explicit missing slash-path module must still trigger L022"
  );

  // Also verify passive session health alert stays completely silent for bytenew-llm!
  const preloaded = loadConfig({ cwd: pyRepo, overrides: { globalRoot } });
  const env = resolveLibraries({ cwd: pyRepo, config: preloaded.config, preloaded });
  const ctx = buildSessionContext(loadLibrariesIndexes(env), {
    currentRepo: "bytenew-llm",
    repoRoot: pyRepo,
    config: preloaded.config,
  });
  assert.equal(ctx.stats.health.total, 0);
  assert.ok(ctx.text.includes("Modules: reply-generation, sentiment-tagging, mq-dispatch"));
});

test("scanRepository extracts Python ORM, raw SQL, multi-engine DB, Milvus FieldSchema, Redis keys without voc_* false positives", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-scan-py-dm-"));
  const repo = path.join(tmp, "demo-py-data");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  writeFile(repo, "requirements.txt", "fastapi\nsqlalchemy\npymilvus\nredis\npsycopg2-binary\npymysql\npydantic\nlanggraph\n");

  // Multi-engine DB file
  writeFile(
    repo,
    "database/exec_engine.py",
    [
      "from sqlalchemy import create_engine",
      "db = config_data['db']['pg-other']",
      "engine = create_engine(f'postgresql://{user}:{pwd}@{host}/{db}')",
      "mysql_db = config_data['db']['mysql-ro']",
      "mysql_engine = create_engine(f'mysql+pymysql://{u}:{p}@{h}/{d}')",
    ].join("\n")
  );

  // SQLAlchemy ORM with Base.metadata.schema (PG)
  writeFile(
    repo,
    "database/t_pf_llm_stats.py",
    [
      "from sqlalchemy import Column, BigInteger, String",
      "from sqlalchemy.ext.declarative import declarative_base",
      "Base = declarative_base()",
      "Base.metadata.schema = 'banniu_global'",
      "class PFLLMStats(Base):",
      "    __tablename__ = 't_pf_llm_stats'",
      "    id = Column(BigInteger, primary_key=True)",
      "    model = Column(String)",
    ].join("\n")
  );

  // SQLAlchemy ORM bound to mysql_engine
  writeFile(
    repo,
    "database/t_company_cap.py",
    [
      "from sqlalchemy import Column, BigInteger, Integer",
      "from sqlalchemy.orm import sessionmaker",
      "from database.exec_engine import mysql_engine",
      "class CompanyCap(Base):",
      "    __tablename__ = 't_worksys_company_version_extend'",
      "    id = Column(BigInteger, primary_key=True)",
      "    consume_num = Column(Integer)",
      "Session = sessionmaker(bind=mysql_engine)",
    ].join("\n")
  );

  // Django ORM
  writeFile(
    repo,
    "billing/models.py",
    [
      "from django.db import models",
      "class InvoiceRecord(models.Model):",
      "    class Meta:",
      "        db_table = 'billing_invoice'",
    ].join("\n")
  );

  // Raw SQL with short docstring + FOR UPDATE SKIP LOCKED (must NOT produce SKIP as table!)
  writeFile(
    repo,
    "storage/task_queue.py",
    [
      '"""任务队列"""',
      "from sqlalchemy import text",
      "def fetch(session):",
      '    """拉取待处理任务"""',
      '    sql = text("""',
      "        SELECT id, task_type FROM banniu_global.voc_task_queue",
      "        WHERE status = 'pending'",
      "        FOR UPDATE SKIP LOCKED",
      '    """)',
      "    return session.execute(sql)",
    ].join("\n")
  );

  // Milvus schema with module-level COLLECTION_NAME & DIM constants
  writeFile(
    repo,
    "database/milvus_service.py",
    [
      "from pymilvus import FieldSchema, DataType",
      "IMAGE_VECTOR_DIM = 2560",
      'COLLECTION_NAME = "work_order_image_vectors"',
      '_OLD_COLLECTION_NAME = "legacy_vectors"',
      "fields = [",
      '    FieldSchema(name="id", dtype=DataType.INT64, is_primary=True, auto_id=True),',
      '    FieldSchema(name="company_id", dtype=DataType.INT64, partition_key=True),',
      '    FieldSchema(name="image_vector", dtype=DataType.FLOAT_VECTOR, dim=IMAGE_VECTOR_DIM),',
      "]",
      'index_params = {"metric_type": "COSINE", "index_type": "HNSW"}',
    ].join("\n")
  );

  // Redis stateful key vs redis_config.get('host') noise
  writeFile(
    repo,
    "common/session.py",
    [
      "import redis",
      "host = redis_config.get('host')",
      "port = redis_config.get('port')",
      "progress_key = f'tag_progress_{self.item.companyId}'",
      "redis_client.setex(progress_key, 3600, '1')",
    ].join("\n")
  );

  // Non-storage Pydantic DTO + LangGraph TypedDict + voc_* identifier that must NOT be misclassified as DB tables
  writeFile(
    repo,
    "flow/voc_comment_v2/python/beginning_of_model.py",
    [
      "from typing import TypedDict",
      "from pydantic import BaseModel",
      "class ReplyRequest(BaseModel):",
      "    content: str",
      "class ReplyGraphState(TypedDict):",
      "    reply: str",
      "voc_comment_process = 'not_a_table'",
      "voc_comment_v2_flow = 'also_not_a_table'",
    ].join("\n")
  );

  const res = scanRepository(repo);
  assert.equal(res.ok, true);
  const dm = res.pythonSignals.dataModels;

  // Engines
  assert.ok(dm.engines.some((e) => e.engine === "postgresql" && e.varName === "engine"));
  assert.ok(dm.engines.some((e) => e.engine === "mysql" && e.varName === "mysql_engine"));

  // SQL tables & ORM
  assert.ok(
    dm.sqlTables.some(
      (t) => t.table === "banniu_global.t_pf_llm_stats" && t.model === "PFLLMStats" && t.orm === "sqlalchemy" && t.engine === "postgresql"
    )
  );
  assert.ok(
    dm.sqlTables.some(
      (t) => t.table === "t_worksys_company_version_extend" && t.model === "CompanyCap" && t.engine === "mysql"
    )
  );
  assert.ok(dm.sqlTables.some((t) => t.table === "billing_invoice" && t.model === "InvoiceRecord" && t.orm === "django"));
  assert.ok(dm.sqlTables.some((t) => t.table === "banniu_global.voc_task_queue" && t.source === "sql"));

  // Must NOT false-positive SKIP or voc_* identifiers
  const tableNames = dm.sqlTables.map((t) => t.table);
  assert.equal(tableNames.includes("SKIP"), false);
  assert.equal(tableNames.includes("voc_comment_process"), false);
  assert.equal(tableNames.includes("voc_comment_v2_flow"), false);

  // Milvus schema
  assert.equal(dm.milvusSchemas.length, 1);
  assert.equal(dm.milvusSchemas[0].collection, "work_order_image_vectors");
  assert.equal(dm.milvusSchemas[0].vectorField, "image_vector");
  assert.equal(dm.milvusSchemas[0].dim, 2560);
  assert.equal(dm.milvusSchemas[0].partitionKey, "company_id");
  assert.equal(dm.milvusSchemas[0].indexType, "HNSW");
  assert.equal(dm.milvusSchemas[0].metricType, "COSINE");

  // Redis keys (no config dict noise)
  assert.deepEqual(
    dm.redisKeys.map((r) => r.pattern),
    ["tag_progress_{companyId}"]
  );

  // Pydantic vs Workflow State separation
  assert.equal(dm.pydanticModelCount, 1);
  assert.equal(dm.workflowStateCount, 1);

  // Suggested hubs MUST surface database files
  const hubFiles = res.pythonSignals.suggestedReads.map((h) => h.file);
  assert.ok(hubFiles.includes("database/exec_engine.py"));
  assert.ok(hubFiles.includes("database/milvus_service.py"));
  assert.ok(hubFiles.includes("database/t_pf_llm_stats.py"));

  // Report rendering
  const report = formatScanReport(res);
  assert.ok(report.includes("Data models & storage"));
  assert.ok(report.includes("`banniu_global.t_pf_llm_stats`"));
  assert.ok(report.includes("`work_order_image_vectors`"));
  assert.ok(report.includes("`tag_progress_{companyId}`"));
  assert.ok(report.includes("Pydantic BaseModel=1, Workflow/TypedDict State=1"));
});

test("validateOverviewQuality emits info notices for Python single-app subheading sprawl and missing data model", () => {
  const fm = {
    type: "overview",
    role: "primary",
    stack: ["python3.12", "fastapi", "postgresql", "milvus"],
    modules: ["reply-gen"],
  };
  const body = [
    "## 职责与边界",
    "- 回评服务。",
    "",
    "## reply-gen",
    "### flow/a\n- a",
    "### flow/b\n- b",
    "### flow/c\n- c",
    "### flow/d\n- d",
    "### flow/e\n- e",
    "### flow/f\n- f",
  ].join("\n");

  const warnings = validateOverviewQuality(fm, body);
  const codes = new Set(warnings.map((w) => w.code));
  assert.ok(codes.has("OV_SUBHEADING_SPRAWL"));
  assert.ok(codes.has("OV_DATA_MODEL_MISSING"));
  assert.equal(warnings.find((w) => w.code === "OV_SUBHEADING_SPRAWL").severity, "info");
  assert.equal(warnings.find((w) => w.code === "OV_DATA_MODEL_MISSING").severity, "info");

  const cleanBody = [
    "## 职责与边界",
    "- 回评服务。",
    "",
    "## 公共技术与调研指南",
    "- **存储与数据模型总览**：PG `t_stats` + Milvus `vec_v2`。",
    "",
    "## reply-gen",
    "- **入口与路由**：`replyModel=2/201/202`",
    "- **数据模型**：写入 `t_stats`。",
  ].join("\n");
  assert.deepEqual(validateOverviewQuality(fm, cleanBody), []);
});
