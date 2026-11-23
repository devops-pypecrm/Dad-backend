import axios from 'axios';

// Happilee REST API (https://api.happilee.io/api/v1), authenticated with an `x-api-key` header.
// Endpoints per Happilee's OpenAPI docs: getTemplateMessages, sendTemplateMessage, sendMessage,
// checkMessageStatus, createContact, updateDynamicTagsToUser, initiateBroadcastMessage, generateUploadedFileUrl.
const BASE_URL = 'https://api.happilee.io/api/v1';

export interface HappileeTemplate {
    template_id: string;
    template_name: string;
    category?: string;
    language?: string;
    status?: string;
    body?: string;
    header?: string;
    footer?: string;
    header_url?: string;
    template_type?: string;
    body_params?: string[];
    header_params?: string[];
    button_params?: string[];
    buttonArray?: any;
    [k: string]: any;
}

export class HappileeService {
    constructor(private apiKey: string) {}

    private headers() {
        return { 'x-api-key': this.apiKey, 'Content-Type': 'application/json' };
    }

    private fail(error: any, fallback: string): never {
        const status = error.response?.status;
        if (status === 401 || status === 403) throw new Error('Invalid Happilee API key, or this key does not have API access. Check the key in your Happilee account.');
        const data = error.response?.data;
        throw new Error((typeof data === 'string' ? data : data?.message) || fallback);
    }

    /** Validates the API key by fetching one template (Happilee has no dedicated "whoami" endpoint). */
    async validate() {
        try {
            const res = await axios.get(`${BASE_URL}/getTemplateMessages`, { headers: this.headers(), params: { limit: 1, pageNumber: 1 }, timeout: 15000 });
            return res.data;
        } catch (error: any) {
            this.fail(error, 'Could not reach Happilee to validate the API key');
        }
    }

    /** One page of templates; `search` filters by name. */
    async getTemplatesPage(opts: { search?: string; limit?: number; pageNumber?: number } = {}): Promise<HappileeTemplate[]> {
        try {
            const res = await axios.get(`${BASE_URL}/getTemplateMessages`, {
                headers: this.headers(),
                params: { search: opts.search || undefined, limit: opts.limit ?? 100, pageNumber: opts.pageNumber ?? 1 },
                timeout: 20000
            });
            return Array.isArray(res.data?.data) ? res.data.data : [];
        } catch (error: any) {
            this.fail(error, 'Failed to fetch Happilee templates');
        }
    }

    /** Every template, following pagination (capped to avoid runaway loops). */
    async getAllTemplates(): Promise<HappileeTemplate[]> {
        const all: HappileeTemplate[] = [];
        const pageSize = 100;
        for (let page = 1; page <= 50; page++) {
            const batch = await this.getTemplatesPage({ limit: pageSize, pageNumber: page });
            all.push(...batch);
            if (batch.length < pageSize) break;
        }
        return all;
    }

    /** Create or update a contact in Happilee. */
    async createContact(contact: { phone: string; countryCode?: string; firstName?: string; lastName?: string; email?: string; tags?: string[] }) {
        const body: any = {
            phone_number: contact.phone.replace(/\D/g, ''),
            country_code: contact.countryCode || '+91',
            first_name: contact.firstName,
            last_name: contact.lastName,
            is_manually_saved: true,
            tags: contact.tags,
            parameters: contact.email ? [{ name: 'email', value: contact.email }] : undefined
        };
        try {
            const res = await axios.post(`${BASE_URL}/createContact`, body, { headers: this.headers(), timeout: 15000 });
            return res.data;
        } catch (error: any) {
            this.fail(error, 'Failed to sync contact to Happilee');
        }
    }

    /** Delivery status of a sent message (`message_uid` from a send call). */
    async checkMessageStatus(messageId: string): Promise<{ messageId: string; status: string } | null> {
        try {
            const res = await axios.post(`${BASE_URL}/checkMessageStatus`, { messageId }, { headers: this.headers(), timeout: 15000 });
            return res.data?.data || null;
        } catch (error: any) {
            this.fail(error, 'Failed to check Happilee message status');
        }
    }

    /**
     * Send an approved template. `templateName` (or Happilee's template id) is resolved against the account's
     * templates; `values` fill the body variables in order, mapped onto the template's own `body_params` names.
     */
    async sendTemplate(phone: string, templateName: string, values: string[] = []) {
        const candidates = await this.getTemplatesPage({ search: templateName, limit: 100 });
        const tpl = candidates.find(t => t.template_name === templateName || String(t.template_id) === templateName);
        if (!tpl) throw new Error(`Template "${templateName}" was not found in your Happilee account.`);
        if (tpl.status && !/^approved$/i.test(tpl.status)) throw new Error(`Template "${templateName}" is ${tpl.status.toLowerCase()} in Happilee and cannot be sent yet.`);

        const names = tpl.body_params?.length ? tpl.body_params : values.map((_, i) => String(i + 1));
        const template_params = values.map((value, i) => ({ name: names[i] ?? String(i + 1), value }));

        try {
            const res = await axios.post(`${BASE_URL}/sendTemplateMessage`, {
                candidate_details: { phone_number: phone.replace(/\D/g, '') },
                template_message_id: String(tpl.template_id),
                template_params
            }, { headers: this.headers(), timeout: 20000 });
            if (res.data?.error) throw new Error(res.data.message || 'Happilee rejected the message');
            return { messages: [{ id: res.data?.message_uid }], raw: res.data };
        } catch (error: any) {
            if (error.response) this.fail(error, 'Failed to send message via Happilee');
            throw error;
        }
    }
}
