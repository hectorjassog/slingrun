set -eu
umask 077
mkdir -p /run/worker
echo "$WORKER_CA" | base64 -d >/run/worker/ca.pem
echo "$WORKER_CERT" | base64 -d >/run/worker/server.pem
echo "$WORKER_KEY" | base64 -d >/run/worker/key.pem
unset WORKER_CA WORKER_CERT WORKER_KEY
mkdir -p /var/lib/docker
mount -t tmpfs -o size=480m tmpfs /var/lib/docker
dockerd --host=unix:///var/run/docker.sock --host="tcp://[::]:2376" --tlsverify --tlscacert=/run/worker/ca.pem --tlscert=/run/worker/server.pem --tlskey=/run/worker/key.pem --bridge=none --iptables=false --ip6tables=false --ip-forward=false --ip-masq=false --storage-driver=overlay2 --log-level=warn &
pid=$!
trap 'kill "$pid"' TERM INT
until docker info >/dev/null 2>&1; do kill -0 "$pid"; sleep 1; done
docker import --change 'WORKDIR /worker' --change 'USER 1000:1000' --change 'ENTRYPOINT ["/usr/local/bin/node","/worker/worker-entry.mjs"]' /job.tar slingrun-worker:0.6.2
echo 'Production worker image ready'
wait "$pid"
