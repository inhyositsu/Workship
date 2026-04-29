# Workship Git Repos

Workship Git Repos 是 Workship 自己管理的 Git repositories。它們不是 GitHub
mirrors 的產品概念；GitHub 只是可選的 publish target。

內部目前仍有 `mirrors` table、`/mirrors` route、`workship_mirror_url` 欄位等 legacy
命名。這些是 implementation compatibility layer,不是新的使用者語彙。使用者文件、
UI 與 operator 語意應使用 **Git Repos**。

## Domain Model

- Workship Git Repo 存在 Workship server 的 bare Git storage。
- Worker 從 Workship Git Repo clone,在 `task-*` branch commit,再 push 回 Workship Git Repo。
- Workship server 在 `/complete` 驗證 worker 回報的 branch 真的存在且相對 base 有 commit。
- GitHub publish 是可選流程。只有 repo 有 GitHub URL 時,才可 publish PR 到 GitHub。
- 不走 GitHub 時,Workship Git Repo 仍可作為 delivery source of truth。

## Local Docker Sync

Docker local 使用者可以先在 UI 建立空 Git Repo,再把它當成本機 Git remote。
Docker Compose 會把 git data plane 綁在 host 的 localhost,並允許本機 Git 免帳密操作：

```bash
cd /path/to/local/product-repo
git remote add workship http://localhost:9418/<repo_name>.git
git push workship main
```

Workship 產生新的 commit 後,再用日常同步指令：

```bash
git pull --ff-only workship main
git push workship main
```

這只適合單使用者 local Docker。`docker-compose.yml` 透過
`WORKSHIP_GIT_ALLOW_ANON=1` 啟用,且 host port 綁定 `127.0.0.1`。

這條路徑不使用 GitHub,也不需要使用者知道 Docker named volume 的實際位置。

## Local Merge Direction

目前 Worker 完成後仍進既有 review / publish gate。若 repo 有 GitHub publish target,
可照舊 publish PR。若使用 Docker local / built-in Git Server,且 repo 的 source of
truth 是 Workship Git Repo,可以使用 admin API local merge:

```http
POST /api/admin/tasks/:id/local-merge
Content-Type: application/json

{"repo":"ExampleRepo"}
```

這會把該 task 在 Workship Git Repo 裡的 `task-*` branch merge 到 repo default
branch,更新 `task_prs.merge_commit` / `merged_at`,並把 task 標為 `done`。若 merge
conflict、feature branch 缺失或 repo metadata 不完整,API 會回 409,且不會 mark-done。

不論走 GitHub publish 或 Workship-local merge,Worker contract 都不變：

- clone Workship Git Repo
- commit on task branch
- push `refs/heads/task-*`
- callback complete
