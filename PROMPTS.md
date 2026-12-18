# Initial Development Prompt

I want to build an AI-powered application on Cloudflare that demonstrates practical use of LLMs, persistent memory, and asynchronous processing.

Rather than building another basic chatbot, I'd like to create a personal AI assistant called **Recall** that can retain useful information about users across conversations. Users should be able to have natural conversations, revisit previous interactions, and inspect or manage what the assistant remembers about them.

Before jumping into implementation, review the relevant Cloudflare documentation and determine the best architecture for this application. I'd prefer to use Cloudflare-native services where practical, but I don't want to introduce services or complexity without a clear reason.

A few architectural considerations:

- **LLM:** Use Llama 3.3 through Workers AI for conversational responses. Evaluate Whisper through Workers AI for voice transcription.
- **State and persistence:** Consider SQLite-backed Durable Objects for managing conversation history and persistent user-specific memory.
- **Orchestration:** Evaluate Cloudflare Workflows for asynchronous tasks such as memory extraction and conversation summarization. These operations shouldn't block the user's conversational experience.
- **Frontend:** Build a responsive chat interface with support for text and voice input, conversation history, and a way to inspect and manage saved memories.

I'd like the memory system to be more thoughtful than simply appending previous messages to every prompt. Consider how to identify useful long-term information, avoid duplicate or contradictory memories, retrieve relevant context, and manage growing conversation histories without unnecessarily increasing LLM token usage.

A few implementation priorities:

1. Keep the application modular, with clear separation between the API layer, LLM integration, conversation management, and memory operations.
2. Handle asynchronous processing, retries, and potential duplicate workflow executions appropriately.
3. Ensure user data and conversations remain isolated.
4. Include sensible error handling for failed LLM requests, transcription, and background processing.
5. Keep the frontend lightweight and responsive without introducing unnecessary dependencies.

Make reasonable architectural and implementation decisions independently. I don't need approval for every individual step, but I do want you to consider trade-offs and avoid overengineering.

Implement the application end-to-end rather than stopping at an architectural proposal.

Throughout development, validate your work by running TypeScript checks, writing unit tests for important functionality, and testing the complete application using `wrangler dev`.

If live Cloudflare services require authentication that isn't available in the development environment, use appropriate mocks to test the surrounding application logic. Clearly distinguish mocked functionality from anything actually verified against Cloudflare.

