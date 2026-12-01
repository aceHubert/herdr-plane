#!/usr/bin/env bash
# 通过国内镜像拉取 Plane AIO 全套镜像并 retag 为标准名称（不动 docker daemon，零重启）。
# 注意：makeplane/plane-aio-community 没有 :latest tag（官方 tag 是 stable / v1.5.x），
# 且 daocloud 有白名单不含它，AIO 走 1panel.live（备选 rat.dev / 1ms.run）。
set -uo pipefail
D=/data/docker-compose/plane
TS() { date +%H:%M:%S; }
AIO_TAG="v1.5.1"

mkdir -p "$D"; cd "$D"

pull_retag () {  # pull_retag <mirror> <src_image[:tag]> <dst_image[:tag]>
  local m="$1" src="$2" dst="$3"
  if docker image inspect "$dst" >/dev/null 2>&1; then echo "[$(TS)] SKIP $dst（已存在）"; return 0; fi
  echo "[$(TS)] pull ${m}/${src} ..."
  if docker pull "$m/$src"; then
    docker tag "$m/$src" "$dst" && docker rmi "$m/$src" >/dev/null
    echo "[$(TS)] OK $dst"
    return 0
  fi
  echo "[$(TS)] FAIL $m/$src"; return 1
}

# plane-aio：依次尝试三个源
AIO_OK=0
for m in docker.1panel.live hub.rat.dev docker.1ms.run; do
  if pull_retag "$m" "makeplane/plane-aio-community:$AIO_TAG" "makeplane/plane-aio-community:deployed"; then
    echo "$AIO_TAG" > "$D/PLANE_TAG"; AIO_OK=1; break
  fi
done
[ $AIO_OK -eq 1 ] || { echo "[$(TS)] FATAL plane-aio 拉取失败（三个源均不可用）"; exit 1; }

M=docker.m.daocloud.io
pull_retag "$M" library/postgres:16-alpine                postgres:16-alpine
pull_retag "$M" library/redis:7-alpine                    redis:7-alpine
pull_retag "$M" library/rabbitmq:3.13-management-alpine   rabbitmq:3.13-management-alpine
pull_retag "$M" minio/minio:latest                        minio/minio:latest
pull_retag "$M" minio/mc:latest                           minio/mc:latest
echo "[$(TS)] PULL-ALL-DONE"
