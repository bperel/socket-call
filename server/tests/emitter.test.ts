import { describe, expect, it } from "bun:test";
import type { Server } from "socket.io";
import {
  getSocketServices,
  type NamespaceProxyTarget,
  useSocketEvents,
} from "../index";

type EmitEvents = {
  notify: (message: string) => void;
  ask: (question: string) => string;
};

type Emitted = {
  path: string[];
  event: string;
  args: unknown[];
  flags: Record<string, unknown>;
  ack: boolean;
};

/**
 * Mimics socket.io operators: `volatile` and `timeout()` flag the operator
 * itself and the next emit resets them, while `to`/`except` move the pending
 * flags to a new operator.
 */
const operator = (log: Emitted[], path: string[], initialFlags = {}) => {
  let flags: Record<string, unknown> = { ...initialFlags };
  const record = (event: string, args: unknown[], ack: boolean) => {
    log.push({ path, event, args, flags, ack });
    flags = {};
  };
  const derive = (step: string) => {
    const pending = flags;
    flags = {};
    return operator(log, [...path, step], pending);
  };
  const self = {
    to: (room: string | string[]) => derive(`to(${room})`),
    except: (room: string | string[]) => derive(`except(${room})`),
    get volatile() {
      flags = { ...flags, volatile: true };
      return self;
    },
    timeout: (ms: number) => {
      flags = { ...flags, timeout: ms };
      return self;
    },
    emit: (event: string, ...args: unknown[]) => {
      record(event, args, false);
      return true;
    },
    emitWithAck: async (event: string, ...args: unknown[]) => {
      record(event, args, true);
      return path[0] === "socket" && path.length === 1
        ? "answer"
        : ["answer 1", "answer 2"];
    },
  };
  return self;
};

const connect = () => {
  const log: Emitted[] = [];
  const socket = Object.assign(operator(log, ["socket"]), {
    on: () => {},
    data: {},
    get broadcast() {
      return operator(log, ["broadcast"]);
    },
    nsp: operator(log, ["nsp"]),
  });
  const namespace = Object.assign(operator(log, ["namespace"]), {
    use: () => {},
    on: (_: string, cb: (s: typeof socket) => void) => cb(socket),
  });
  let services!: NamespaceProxyTarget<typeof socket, EmitEvents>;
  const { server } = useSocketEvents<
    (s: NamespaceProxyTarget<any, EmitEvents>) => {},
    EmitEvents
  >("/t", {
    listenEvents: (s) => {
      services = s;
      return {};
    },
    middlewares: [],
  });
  const namespaceEmitter = server({
    of: () => namespace,
  } as unknown as Server);
  return { log, socket, services, namespaceEmitter };
};

const sent = ({ path, event, args, flags }: Emitted) => ({
  path,
  event,
  args,
  flags,
});

describe("server-sent events", () => {
  it("emits to the socket itself by default", () => {
    const { log, services } = connect();

    services.notify("hi");

    expect(log.map(sent)).toEqual([
      { path: ["socket"], event: "notify", args: ["hi"], flags: {} },
    ]);
  });

  it("broadcasts to every other socket of the namespace", () => {
    const { log, services } = connect();

    services._broadcast.notify("hi");

    expect(log.map(sent)).toEqual([
      { path: ["broadcast"], event: "notify", args: ["hi"], flags: {} },
    ]);
  });

  it("emits to the whole namespace, sender included", () => {
    const { log, services } = connect();

    services._namespace._to("room-1").notify("hi");

    expect(log[0].path).toEqual(["nsp", "to(room-1)"]);
  });

  it("chains rooms, exclusions and volatile", () => {
    const { log, services } = connect();

    services._to(["a", "b"])._except("c")._volatile.notify("hi");

    expect(log.map(sent)).toEqual([
      {
        path: ["socket", "to(a,b)", "except(c)"],
        event: "notify",
        args: ["hi"],
        flags: { volatile: true },
      },
    ]);
  });

  it("does not leak a modifier that is read but not used yet", () => {
    const { log, services } = connect();

    const volatile = services._volatile;
    services.notify("plain");
    volatile.notify("volatile");

    expect(log.map(({ flags }) => flags)).toEqual([{}, { volatile: true }]);
  });

  it("resolves with the client's answer", async () => {
    const { log, services } = connect();

    const answer = await services._timeout(5000).ask("?");

    expect(answer).toBe("answer");
    expect(log[0]).toMatchObject({
      path: ["socket"],
      flags: { timeout: 5000 },
      ack: true,
    });
  });

  it("resolves with every answer of a broadcast", async () => {
    const { services } = connect();

    const answers = await services._namespace._timeout(1000).ask("?");

    expect(answers).toEqual(["answer 1", "answer 2"]);
  });

  it("returns a namespace emitter from server()", () => {
    const { log, namespaceEmitter } = connect();

    namespaceEmitter._to("user:1").notify("hi");

    expect(log[0].path).toEqual(["namespace", "to(user:1)"]);
  });

  it("builds the same services for a socket outside of a connection", () => {
    const { log, socket } = connect();
    const services = getSocketServices<any, EmitEvents>(socket);

    services._broadcast.notify("hi");

    expect(services._socket).toBe(socket);
    expect(log[0].path).toEqual(["broadcast"]);
  });

  it("exposes the socket and is not mistaken for a thenable", () => {
    const { socket, services } = connect();

    expect(services._socket).toBe(socket);
    expect((services as { then?: unknown }).then).toBeUndefined();
  });
});
