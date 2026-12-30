// The MCP SDK's types name this DOM type, which @types/node does not declare globally.
type HeadersInit = NonNullable<ConstructorParameters<typeof Headers>[0]>;
