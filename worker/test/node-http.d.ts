// Minimal Node HTTP declarations for the local-only Vitest mock server.
// Production Worker source continues to use the Cloudflare Web APIs.
declare module 'node:http' {
  export interface IncomingMessage {
    url?: string;
    socket: { destroy(): void };
  }
  export interface ServerResponse {
    writeHead(statusCode: number, headers?: Record<string, string>): this;
    write(chunk: Uint8Array | string): boolean;
    end(chunk?: Uint8Array | string): void;
  }
  export interface Server {
    once(event: 'error', listener: (error: Error) => void): this;
    listen(port: number, hostname: string, listener: () => void): this;
    address(): { port: number } | string | null;
    close(callback: (error?: Error) => void): void;
  }
  export function createServer(
    listener: (request: IncomingMessage, response: ServerResponse) => void,
  ): Server;
}

declare module 'node:net' {
  export interface AddressInfo {
    port: number;
  }
}
