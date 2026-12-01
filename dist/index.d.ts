#!/usr/bin/env node
export { OiAcpProxy } from './proxy.js';
export { OiRpcProcess, resolveOiExecutable } from './oi-process.js';
export * from './capabilities.js';
export * from './models-config.js';
export * from './titles.js';
export * from './usage.js';
export * from './fork.js';
export * from './history.js';
export * from './subagents.js';
export * from './activity.js';
export * from './types.js';
export interface ParsedCliArgs {
    oiPath?: string;
    oiArgs: string[];
    help: boolean;
    version: boolean;
}
export declare function parseCliArgs(argv: readonly string[]): ParsedCliArgs;
export declare function isMainEntrypoint(argv1: string | undefined, metaUrl: string): boolean;
