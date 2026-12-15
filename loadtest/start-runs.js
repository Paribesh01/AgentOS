// k6: start RUNS bench runs through the API as fast as VUS clients can.
//   docker run --rm -i --add-host=host.docker.internal:host-gateway \
//     -e API=http://host.docker.internal:4000 -e KEY=dev-key -e RUNS=1000 \
//     grafana/k6 run - < loadtest/start-runs.js
import http from "k6/http";
import { check } from "k6";

const RUNS = Number(__ENV.RUNS || 1000);
const VUS = Number(__ENV.VUS || 20);

export const options = {
  scenarios: {
    start: { executor: "shared-iterations", vus: VUS, iterations: RUNS, maxDuration: "5m" },
  },
  thresholds: { http_req_failed: ["rate<0.01"], http_req_duration: ["p(95)<500"] },
};

export default function () {
  const res = http.post(
    `${__ENV.API || "http://localhost:4000"}/runs`,
    JSON.stringify({ workflow: "bench", input: { workMs: Number(__ENV.WORK_MS || 50) } }),
    {
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${__ENV.KEY || "dev-key"}`,
        "idempotency-key": `${__ENV.BATCH || "bench"}-${__VU}-${__ITER}`,
      },
    },
  );
  check(res, { "run created": (r) => r.status === 201 });
}
