import { GoogleGenAI } from "@google/genai";
import * as vscode from 'vscode';
import { compactDiff, redactSecrets } from './promptSafety';

const NOTHING_TO_SEND = 'Nothing to send: there are no text changes outside files that hold credentials, which are never sent to the model.';

export class AIService {
    private client: GoogleGenAI | null = null;
    private modelId: string = "models/gemini-3-flash-preview";

    constructor() {
        this.init();
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('chronos.ai')) {
                this.init();
            }
        });
    }

    private init() {
        const config = vscode.workspace.getConfiguration('chronos.ai');
        const key = config.get<string>('apiKey')?.trim();
        this.modelId = config.get<string>('model', 'models/gemini-3-flash-preview');

        if (key && key !== "") {
            this.client = new GoogleGenAI({ apiKey: key });
        } else {
            this.client = null;
        }
    }

    public isEnabled(feature: string): boolean {
        const config = vscode.workspace.getConfiguration('chronos.ai');
        return !!this.client && config.get<boolean>(feature, true);
    }

    public isConfigured(): boolean {
        return !!this.client;
    }

    /** Why "Explain" cannot run, or undefined when it can. */
    public explainUnavailableReason(): string | undefined {
        if (!this.client) return 'AI is not configured. Add your Gemini API key in the chronos.ai.apiKey setting.';
        if (!this.isEnabled('explainChanges')) return 'Explain is turned off. Enable the chronos.ai.explainChanges setting.';
        return undefined;
    }

    /**
     * `ok` separates the model's answer from a message about why there is none,
     * so that a failure is never stored as if it were an answer.
     */
    private async request(prompt: string): Promise<{ ok: boolean, text: string }> {
        if (!this.client) {
            console.error("AIService: Client not initialized");
            return { ok: false, text: "AI Client not initialized. Please configure your API key in Settings." };
        }
        try {
            const response = await this.client.models.generateContent({
                model: this.modelId,
                contents: redactSecrets(prompt),
            });
            
            const text = response.text || "";
            if (!text) {
                console.warn("AIService: Received empty response from Gemini");
            }
            return { ok: !!text, text };
        } catch (e: any) {
            console.error("Gemini API Error:", e);
            
            // Handle common API key errors with user-friendly messages
            const errorMsg = e instanceof Error ? e.message : String(e);
            if (errorMsg.includes("API Key not found") || errorMsg.includes("API_KEY_INVALID")) {
                return { ok: false, text: "Error: Invalid API key. Please check your Gemini API key in Settings." };
            }
            
            return { ok: false, text: `Error: ${errorMsg}` };
        }
    }

    private async generate(prompt: string): Promise<string> {
        return (await this.request(prompt)).text;
    }

    /** A few words for a snapshot label, or '' when there is no real answer. */
    async summarizeDiff(diff: string): Promise<string> {
        const changes = compactDiff(diff || '', 4000);
        if (!changes) return "";
        
        const config = vscode.workspace.getConfiguration('chronos.ai');
        const language = config.get<string>('language', 'English');
        
        const prompt = `Analyze this code diff and provide a concise summary (max 5 words) describing the change in ${language}. Strictly plain text, no markdown, no quotes.\n\n${changes}`;
        
        const result = await this.request(prompt);
        return result.ok ? result.text.trim() : "";
    }

    async explainDiff(diff: string): Promise<string> {
        if (!diff || diff.trim().length === 0) return "No changes to explain.";
        const changes = compactDiff(diff, 6000);
        if (!changes) return NOTHING_TO_SEND;

        const config = vscode.workspace.getConfiguration('chronos.ai');
        const language = config.get<string>('language', 'English');
        
        const prompt = `You are an expert software engineer. Explain the purpose and logic of the following code changes in ${language}. 
        Focus on the "Why" and "What", not just the syntax. 
        Keep it brief (max 3 sentences).
        Code Diff:\n\n${changes}`;

        return await this.generate(prompt);
    }

    async experimentPostMortem(diff: string, kept: boolean): Promise<string> {
        const changes = compactDiff(diff || '', 6000);
        if (!changes) return "";

        const config = vscode.workspace.getConfiguration('chronos.ai');
        const language = config.get<string>('language', 'English');

        const action = kept ? "committed/kept" : "discarded";
        const prompt = `The user just ${action} an experimental code session. 
        Analyze the diff below and generate a short "Post-Mortem" note in ${language}.
        If kept, suggest a good commit message.
        If discarded, summarize what was attempted.
        Keep it concise.\n\n${changes}`;

        return await this.generate(prompt);
    }

    async semanticSearch(query: string, snapshotsMeta: string): Promise<string> {
        const prompt = `You are an AI assistant helping a developer search their code history.
        User Query: "${query}"
        
        Available Snapshots (ID, Label, File, Date):
        ${snapshotsMeta}
        
        Analyze the query and the labels/paths. Return a JSON array of Snapshot IDs that are most relevant to the user's intent. 
        Return ONLY the JSON array, no other text.`;
        
        return await this.generate(prompt);
    }

    async generateCommitMessage(diffs: string): Promise<string> {
        const changes = compactDiff(diffs, 10000);
        if (!changes) return NOTHING_TO_SEND;
        const config = vscode.workspace.getConfiguration('chronos.ai');
        const language = config.get<string>('language', 'English');
        const prompt = `You are an expert developer. Based on the following combined diffs of changes made since the last commit, generate a structured, professional Git commit message in ${language}.
        Use Conventional Commits format. 
        Summarize the main changes clearly.
        
        Diffs:
        ${changes}
        
        Commit Message:`;
        
        return await this.generate(prompt);
    }

    async generateDailyBriefing(summaryData: string): Promise<string> {
        const config = vscode.workspace.getConfiguration('chronos.ai');
        const language = config.get<string>('language', 'English');
        
        const prompt = `You are a helpful coding assistant. Below is a summary of a developer's activity from their previous session (filenames and change summaries).
        Generate a friendly "Daily Briefing" that summarizes their progress in ${language}. 
        Focus on high-level achievements (e.g., "Yesterday you refactored the Auth module...").
        Keep it to 2-3 bullet points.
        
        Activity Data:
        ${summaryData}
        
        Briefing:`;
        
        return await this.generate(prompt);
    }

    async generateChangelog(activityData: string): Promise<string> {
        const config = vscode.workspace.getConfiguration('chronos.ai');
        const language = config.get<string>('language', 'English');

        const prompt = `You are an expert technical writer. Based on the following historical activity data (filenames and change summaries), generate a professional CHANGELOG.md draft in ${language}.
        Organize it by categories (e.g., Features, Bug Fixes, Refactoring).
        Use clean Markdown formatting.
        
        Activity Data:
        ${activityData}
        
        Changelog Draft:`;
        
        return await this.generate(prompt);
    }
}