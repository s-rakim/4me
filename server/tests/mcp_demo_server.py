"""A tiny stdio MCP server used by the tests."""
from mcp.server.mcpserver import MCPServer

server = MCPServer("notes")


@server.tool()
def add_note(text: str) -> str:
    """Save a note."""
    return f"saved: {text}"


if __name__ == "__main__":
    server.run()
