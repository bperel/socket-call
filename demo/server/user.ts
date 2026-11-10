import type { Socket } from "socket.io";
import * as v from "valibot";
import {
  type NamespaceProxyTarget,
  type ServerSentStartEndEvents,
  useSocketEvents,
} from "socket-call-server";
import { ev } from "socket-call-server/valibot";
import namespaces from "./namespaces";

type SessionData = {
  user?: {
    username: string;
  };
};

type UserServerSentLongRunningEvents = {
  showProgress: (processId: number) => void;
};

type UserServerSentEvents =
  ServerSentStartEndEvents<UserServerSentLongRunningEvents> & {
    showReminder: (message: string) => void;
    userLoggedIn: (username: string) => void;
    // A return type makes the event wait for the client listener's answer
    askConfirmation: (question: string) => boolean;
  };

const TOO_SHORT = "Username must be at least 3 characters long";
const TOO_LONG = "Username must be at most 20 characters long";
const NO_PASSWORD = "Password must not be empty";

const listenEvents = (services: UserServices) => {
  console.log("User namespace connected");
  return {
    // Both events answer with the same typed messages. Only `login` can also
    // answer VALIDATION_ERROR: a hand-written guard takes the declared
    // parameter types on trust, while the schema checks them at runtime.
    login: ev(
      v.pipe(v.string(), v.minLength(3, TOO_SHORT), v.maxLength(20, TOO_LONG)),
      v.pipe(v.string(), v.nonEmpty(NO_PASSWORD)),
    )(async (username, password) => {
      services._socket.data.user = { username };
      console.log(
        `User ${username} logged in with a ${password.length}-character password`,
      );
      // Every other connected client is told, not this one
      services._broadcast.userLoggedIn(username);
      return `You are now logged in ${username}!`;
    }),
    otherLogin: async (username: string, password: string) => {
      if (username.length < 3) {
        return { error: TOO_SHORT } as const;
      }
      if (username.length > 20) {
        return { error: TOO_LONG } as const;
      }
      if (password.length === 0) {
        return { error: NO_PASSWORD } as const;
      }
      services._socket.data.user = { username };
      console.log(
        `User ${username} logged in with a ${password.length}-character password`,
      );
      return `You are now logged in ${username}!`;
    },
    // A trailing optional schema drops the argument from the call, so the
    // client calls this with a message or with nothing at all.
    sendReminderIn5Seconds: ev(v.optional(v.string()))(async (message) => {
      setTimeout(() => {
        services.showReminder(
          message ??
            `Hey ${services._socket.data.user!.username}, you asked me to remind you!`,
        );
      }, 5000);
    }),
    deleteAccount: async () => {
      const confirmed = await services
        ._timeout(30_000)
        .askConfirmation("Really delete your account?");
      return confirmed
        ? "Account deleted (not really, this is a demo)"
        : "Deletion cancelled";
    },
    runProcess: async () => {
      const processId = ~~(Math.random() * 1000);
      services.showProgress(processId);
      setTimeout(() => {
        services.showProgressEnd(processId);
      }, 2000);
    },
  };
};

type UserServices = NamespaceProxyTarget<
  Socket<typeof listenEvents, UserServerSentEvents, object, SessionData>,
  UserServerSentEvents
>;

const { client, server } = useSocketEvents<
  typeof listenEvents,
  UserServerSentEvents
>(namespaces.USER, {
  listenEvents,
  middlewares: [],
});

export { client, server };
export type ClientEmitEvents = (typeof client)["emitEvents"];
export type ClientListenEvents = (typeof client)["listenEventsInterfaces"];
