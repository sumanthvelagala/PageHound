# Python RAG Server (archived)

Original server-side RAG implementation. Archived when the project pivoted to a
browser-first MCP memory product (PageHound).

## What's here

| File | Description |
|------|-------------|
| `app.py` | Gradio UI — deployed to HF Spaces ZeroGPU. Per-session in-memory ChromaDB + BM25. Session TTL 20 min, max 5 PDFs / 300 chunks / 300 sessions. |
| `front.py` | Streamlit version of app.py for local dev. |
| `main.py` | FastAPI backend — `/store` and `/query` endpoints. Persistent ChromaDB at `/Users/Sumanth/Terminal/DataBase`. |
| `ingest.py` | Batch ingest 15 papers into persistent ChromaDB (`--fresh` flag). |
| `eval.py` | Recall@5/10/20 eval: hybrid RRF vs BM25 baseline, 60 questions × 15 papers. |
| `eval_models.py` | In-process model comparison: all-mpnet-base-v2 vs all-MiniLM-L6-v2. |
| `compare.py` | TinyLlama generative vs extractive QA head-to-head (15 questions, lease.pdf). |
| `embedding.py` | SentenceTransformer("all-mpnet-base-v2") encode wrapper. |
| `chunking.py` | `sliding_window_chunks()` and `page_aware_chunks()` — 128 tokens, 32 overlap. Mirrored in `browser/src/chunker.ts`. |
| `cleaners.py` | PDF text cleaning — hyphenated line breaks, page numbers, whitespace. |

## Stack
- Python 3.13, FastAPI, Gradio, Streamlit
- ChromaDB (in-memory for sessions, persistent for eval)
- sentence-transformers: all-mpnet-base-v2 (768d)
- rank-bm25, pypdf, torch

## Eval results
- Hybrid RRF: Recall@10 = 91.7% (55/60) vs BM25 65% baseline
- Extractive QA: 14/15 (93%) vs TinyLlama 5/15 (33%)

## Run (from repo root, with venv active)
```bash
python archive/python-rag-server/app.py
uvicorn archive.python-rag-server.main:app --host 127.0.0.1 --port 8000
streamlit run archive/python-rag-server/front.py
```
