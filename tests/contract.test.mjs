import test from "node:test";
import assert from "node:assert/strict";
import { openEvents, startServer } from "./helpers/servers.mjs";

const targets = [
  { name: "Node", kind: "node" },
  { name: "Worker", kind: "worker" },
];

for (const target of targets) {
  test(`${target.name}: signaling API contract`, async (t) => {
    const server = await startServer(target.kind);
    const eventStreams = [];
    t.after(async () => {
      await Promise.all(eventStreams.map((events) => events.close()));
      await server.close();
    });
    const { baseUrl } = server;
    const request = (path, body) => fetch(`${baseUrl}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const hostResponse = await request("/api/host", { pin: "123456" });
    assert.equal(hostResponse.status, 200);
    const { room, token: hostToken } = await hostResponse.json();
    assert.match(room, /^\d{6}$/);
    assert.ok(hostToken);

    const roomInfo = await (await request(`/api/room?room=${room}`)).json();
    assert.deepEqual(roomInfo, { exists: true, pinRequired: true });
    assert.deepEqual(await (await request("/api/room?room=invalid")).json(), { exists: false });

    const hostEvents = await openEvents(baseUrl, room, "host", hostToken);
    eventStreams.push(hostEvents);

    const viewers = [];
    for (let index = 0; index < 4; index++) {
      const response = await request("/api/join", { room, pin: "123456" });
      assert.equal(response.status, 200);
      viewers.push(await response.json());
      assert.equal((await hostEvents.nextMessage()).type, "viewer");
    }
    assert.equal((await request("/api/join", { room, pin: "123456" })).status, 409);

    const viewerEvents = await openEvents(baseUrl, room, viewers[0].id, viewers[0].token);
    const secondViewerEvents = await openEvents(baseUrl, room, viewers[1].id, viewers[1].token);
    eventStreams.push(viewerEvents, secondViewerEvents);

    const invalidSignal = await request("/api/signal", {
      room, id: "host", token: hostToken, to: viewers[0].id, data: { command: "not signaling" },
    });
    assert.equal(invalidSignal.status, 400);

    const signalData = { candidate: { candidate: "candidate:1 1 UDP 1 192.168.1.2 5000 typ host" } };
    assert.equal((await request("/api/signal", {
      room, id: viewers[0].id, token: viewers[0].token, data: signalData,
    })).status, 200);
    assert.deepEqual(await hostEvents.nextMessage(), {
      type: "signal", from: viewers[0].id, data: signalData,
    });

    assert.equal((await request("/api/signal", {
      room, id: "host", token: hostToken, to: viewers[0].id, data: signalData,
    })).status, 200);
    assert.deepEqual(await viewerEvents.nextMessage(), { type: "signal", data: signalData });

    assert.equal((await request("/api/close", {
      room, id: viewers[0].id, token: viewers[0].token,
    })).status, 200);
    assert.deepEqual(await hostEvents.nextMessage(), { type: "leave", id: viewers[0].id });
    assert.equal((await request("/api/join", { room, pin: "123456" })).status, 200);

    // 満員409もjoin-failに記録されるため、誤PINは4回で上限5回に達する (B2-01)
    for (let attempt = 0; attempt < 4; attempt++) {
      const failedJoin = await request("/api/join", { room, pin: "000000" });
      assert.equal(failedJoin.status, 403);
    }
    assert.equal((await request("/api/join", { room, pin: "000000" })).status, 429);

    assert.equal((await request("/api/close", {
      room, id: "host", token: hostToken,
    })).status, 200);
    assert.deepEqual(await secondViewerEvents.nextMessage(), { type: "ended" });
  });
}
