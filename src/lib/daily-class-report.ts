/**
 * SERVER-ONLY: Daily Class Report for OMs — Monday to Friday at 18:00 (institution time zone).
 *
 * Every OM gets one email with one coloured Excel file attached: one tab per college of the OM (the same colleges
 * and professors the OM sees in Class Verification), listing every class of that day — submitted or not
 * ("Report Pending"), with the report and verification status. CC: the usual Tech Team / admin copy (HR is not
 * copied, like the other academic mails). No email when the OM has no class that day.
 *
 * Runs from the in-process scheduler (src/lib/scheduler.ts) and from /api/cron/daily-class-report.
 * Never twice: one JobRun per day ("daily-class-report:<date>") and one ReminderLog per OM per day.
 */
import { Employee, JobRun, ReminderLog } from '@/models/Schemas';
import { zonedNow, ACADEMIC_TZ, getAcademicScope, professorsInScope, nowISO, type AcademicScope } from '@/lib/academic';
import { buildClassList } from '@/lib/class-record-workflow';
import { CLASS_STATUS_LABEL, roleShort } from '@/lib/academic-status';
import { sendMailInternal } from '@/lib/mail-server';
import { getAcademicNotificationTemplate } from '@/lib/mail-templates';

export const DAILY_REPORT_MINUTES = 18 * 60;          // 6:00 PM
const WORK_DAYS = [1, 2, 3, 4, 5];                     // Monday – Friday
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The report day (YYYY-MM-DD) when it is Monday–Friday and 18:00 has passed, else null */
export function dailyReportDue(at: Date = new Date()): string | null {
    const z = zonedNow(at);
    return WORK_DAYS.includes(z.dow) && z.minutes >= DAILY_REPORT_MINUTES ? z.ymd : null;
}

async function claim(model: any, key: string, extra: any) {
    await model.init();
    try { await model.create({ key, ...extra }); return true; }
    catch (e: any) {
        if (e?.code !== 11000) throw e;
        const retried = await model.findOneAndUpdate({ key, status: 'FAILED' }, { $set: { ...extra } });
        return !!retried;
    }
}

const dmy = (ymd: string) => (/^\d{4}-\d{2}-\d{2}$/.test(ymd) ? `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}` : ymd || '');
const dayName = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
const dmyTime = (iso?: string) => {
    if (!iso) return '';
    const d = new Date(iso); if (isNaN(d.getTime())) return '';
    return d.toLocaleString('en-GB', { timeZone: ACADEMIC_TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).replace(',', '');
};

// ───────────── one class → one sheet row (same rules as the Class Verification table) ─────────────
const REVERTED = ['OM_REVERTED', 'CL_CH_REVERTED'];
const OM_DONE = ['OM_VERIFIED', 'PENDING_CL_CH', 'CL_CH_VERIFIED', 'PENDING_HOI', 'COMPLETED', 'CL_CH_REVERTED'];
export function classRow(item: any, now: number = Date.now()) {
    const rep: any = item.virtual ? null : item;
    const ps: string = item.pipelineStatus || 'PENDING_PROFESSOR';
    const recorded = !item.virtual && ps !== 'PENDING_PROFESSOR';
    const started = (() => { const t = new Date(`${item.date}T${String(item.timeStart || '').padStart(5, '0')}:00+05:30`).getTime(); return !isNaN(t) && t <= now; })();
    const report = REVERTED.includes(ps) ? 'Reverted' : recorded ? (ps === 'COMPLETED' ? 'Verified' : 'Submitted')
        : item.classEnded ? 'Report Pending' : started ? 'In Progress' : 'Scheduled';
    const om = rep?.omVerification || {};
    const fin = rep?.finalVerification?.status === 'VERIFIED' ? rep.finalVerification
        : rep?.hoiVerification?.status === 'VERIFIED' ? { ...rep.hoiVerification, role: rep.hoiVerification.role || 'HOI' } : (rep?.finalVerification || {});
    const omState = !recorded && ps !== 'OM_REVERTED' ? '—' : ps === 'OM_REVERTED' ? 'Sent back' : OM_DONE.includes(ps) ? 'Verified' : 'Pending';
    const finalState = !recorded && ps !== 'OM_REVERTED' ? '—' : ps === 'COMPLETED' ? 'Verified' : ps === 'CL_CH_REVERTED' ? 'Sent back'
        : ['OM_VERIFIED', 'PENDING_CL_CH', 'CL_CH_VERIFIED', 'PENDING_HOI'].includes(ps) ? 'Pending' : 'Waiting for OM';
    const omDone = omState === 'Verified' || omState === 'Sent back';
    const finDone = finalState === 'Verified' || finalState === 'Sent back';
    const notesUrl = rep?.lectureNotes?.notesUrl || '';
    return {
        'Time': [item.timeStart, item.timeStop].filter(Boolean).join(' - '),
        'Lecture #': item.lectureNumber ?? '',
        'Professor': item.facultyName || '',
        'Subject': item.courseName || item.subjectName || '',
        'Subject Code': item.subjectCode || '',
        'Topic': item.topicsCovered || '',
        'Class / Course': item.className || item.stream || '',
        'Year': item.year || '', 'Semester': item.semester || '', 'Section': item.section || '',
        'Lecture Type': item.lectureType || '',
        'Attendees': recorded && typeof rep?.numberOfAttendees === 'number' && rep?.totalStudents ? rep.numberOfAttendees : '',
        'Total Students': recorded && rep?.totalStudents ? rep.totalStudents : '',
        'Report': report,
        'Status': CLASS_STATUS_LABEL[ps] || ps,
        'OM Verification': omState,
        'OM Verified By': omDone ? om.byName || '' : '',
        'OM Time': omDone ? dmyTime(om.at) : '',
        'Final Verification (CL / CH / HOI)': finalState,
        'Final By': finDone ? [roleShort(fin.role) || fin.role || '', fin.byName ? `(${fin.byName})` : ''].filter(Boolean).join(' ') : '',
        'Final Time': finDone ? dmyTime(fin.at) : '',
        'Sent Back Reason': ps === 'OM_REVERTED' ? om.comment || '' : ps === 'CL_CH_REVERTED' ? fin.comment || rep?.clRemarks || '' : '',
        'Notes': notesUrl || (rep?.notesMissing ? `Not submitted${rep?.notesMissingReason ? `: ${rep.notesMissingReason}` : ''}` : (!recorded && item.classEnded) ? 'Pending' : ''),
        'Assignment': rep?.assignment?.assignmentUrl || (rep?.assignment?.hasAssignment ? 'Uploaded' : ''),
    };
}

// ───────────── colours (same scheme as the Class Verification download) ─────────────
const COL_GROUP: [RegExp, string][] = [
    [/^(Attendees|Total Students)$/, 'FF0369A1'], [/^(Report|Status)$/, 'FF4338CA'], [/^OM /, 'FFB45309'],
    [/^Final/, 'FF7E22CE'], [/^Sent Back Reason$/, 'FFB91C1C'], [/^(Notes|Assignment)$/, 'FF047857'],
];
const headColour = (k: string) => COL_GROUP.find(([re]) => re.test(k))?.[1] || 'FF0F766E';
const valueColour = (v: string): [string, string] | null => {
    if (/^(Verified|Completed)$/.test(v)) return ['FFDCFCE7', 'FF166534'];
    if (/Sent back|Reverted/.test(v)) return ['FFFEE2E2', 'FF991B1B'];
    if (/^Report Pending$|^Pending Professor$/.test(v)) return ['FFFFEDD5', 'FF9A3412'];
    if (/Pending|Waiting for OM/.test(v)) return ['FFFEF3C7', 'FF92400E'];
    if (/^(Submitted|In Progress|Scheduled)$/.test(v)) return ['FFDBEAFE', 'FF1E40AF'];
    return null;
};
const COLOURED = new Set(['Report', 'Status', 'OM Verification', 'Final Verification (CL / CH / HOI)']);
const COLUMNS = Object.keys(classRow({ date: '2026-01-01', virtual: true }));

/** Excel tab name: max 31 characters, no \ / ? * [ ] : and unique */
function tabName(name: string, used: Set<string>) {
    let base = String(name || 'College').replace(/[\\/?*[\]:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31).trim() || 'College';
    let n = base, i = 2;
    while (used.has(n.toLowerCase())) { const s = ` (${i++})`; n = base.slice(0, 31 - s.length).trim() + s; }
    used.add(n.toLowerCase());
    return n;
}

export type CollegeSheet = { college: string; rows: Record<string, any>[] };
export const sheetCounts = (rows: Record<string, any>[]) => ({
    total: rows.length,
    submitted: rows.filter(r => ['Submitted', 'Verified', 'Reverted'].includes(r.Report)).length,
    pending: rows.filter(r => r.Report === 'Report Pending').length,
    verified: rows.filter(r => r.Report === 'Verified').length,
    sentBack: rows.filter(r => r.Report === 'Reverted').length,
});

/** One workbook, one coloured tab per college */
export async function buildDailyWorkbook(sheets: CollegeSheet[], date: string, omName: string): Promise<Buffer> {
    const mod: any = await import('exceljs'); const ExcelJS: any = mod.default || mod;
    const wb = new ExcelJS.Workbook(); wb.creator = 'GOG OMS'; wb.created = new Date();
    const used = new Set<string>();
    const thin = { style: 'thin', color: { argb: 'FFD4D4D8' } };
    const box = { top: thin, bottom: thin, left: thin, right: thin };
    const fill = (argb: string) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
    for (const s of sheets) {
        const ws = wb.addWorksheet(tabName(s.college, used), { views: [{ state: 'frozen', ySplit: 3 }], properties: { tabColor: { argb: 'FF065F46' } } });
        const keys = COLUMNS;
        const c = sheetCounts(s.rows);
        ws.mergeCells(1, 1, 1, keys.length); ws.mergeCells(2, 1, 2, keys.length);
        const t = ws.getCell(1, 1);
        t.value = `${s.college} — Daily Class Report — ${dmy(date)} (${dayName(date)})`;
        t.font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } }; t.fill = fill('FF065F46'); t.alignment = { vertical: 'middle', indent: 1 };
        ws.getRow(1).height = 26;
        const sub = ws.getCell(2, 1);
        sub.value = `OM: ${omName} · ${c.total} class${c.total === 1 ? '' : 'es'} · ${c.submitted} submitted · ${c.pending} report pending · ${c.verified} verified${c.sentBack ? ` · ${c.sentBack} sent back` : ''} · generated ${dmyTime(new Date().toISOString())}`;
        sub.font = { italic: true, size: 10, color: { argb: 'FF065F46' } }; sub.fill = fill('FFD1FAE5'); sub.alignment = { vertical: 'middle', indent: 1 };
        ws.getRow(2).height = 18;
        const head = ws.getRow(3); head.height = 30;
        keys.forEach((k, i) => {
            const cell = head.getCell(i + 1); cell.value = k;
            cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = fill(headColour(k));
            cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }; cell.border = box;
        });
        if (!s.rows.length) {
            ws.mergeCells(4, 1, 4, keys.length);
            const e = ws.getCell(4, 1); e.value = 'No classes scheduled at this college today.';
            e.font = { italic: true, color: { argb: 'FF71717A' } }; e.alignment = { horizontal: 'center' };
        }
        s.rows.forEach((o, n) => {
            const row = ws.getRow(4 + n);
            keys.forEach((k, i) => {
                const cell = row.getCell(i + 1); const v = o[k];
                const link = typeof v === 'string' && /^https?:\/\//.test(v);
                cell.value = link ? { text: v, hyperlink: v } : v === '' ? null : v;
                cell.border = box; cell.alignment = { vertical: 'top', wrapText: true };
                const vc = COLOURED.has(k) && typeof v === 'string' ? valueColour(v) : null;
                if (vc) { cell.fill = fill(vc[0]); cell.font = { bold: true, color: { argb: vc[1] } }; }
                else if (link) cell.font = { color: { argb: 'FF2563EB' }, underline: true };
                else if (n % 2 === 1) cell.fill = fill('FFF4F4F5');
                if (k === 'Professor') cell.font = { ...(cell.font || {}), bold: true };
            });
        });
        keys.forEach((k, i) => { ws.getColumn(i + 1).width = Math.min(45, Math.max(k.length > 14 ? 14 : k.length + 2, ...s.rows.map(o => String(o[k] ?? '').length + 2))); });
        if (s.rows.length) ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3 + s.rows.length, column: keys.length } };
        ws.pageSetup = { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 } };
        ws.pageSetup.printTitlesRow = '1:3';
    }
    return Buffer.from(await wb.xlsx.writeBuffer());
}

// ───────────── the OM's colleges and classes of one day ─────────────
const sameCollege = (c: { id: string; name: string; keys?: string[] }, v?: string) => {
    const x = String(v || '').trim().toLowerCase();
    return !!x && [c.id, c.name, ...(c.keys || [])].some(k => String(k || '').trim().toLowerCase() === x);
};

/** One sheet per college of the OM (as in Class Verification), with that day's classes of the college */
export async function omDailySheets(om: any, date: string): Promise<CollegeSheet[]> {
    const scope: AcademicScope = await getAcademicScope({ role: 'OM', employee: om });
    const sheets: CollegeSheet[] = [];
    const seen = new Set<string>();
    for (const c of scope.colleges) {
        const profs = await professorsInScope(scope, c.id);
        const items = profs.length ? await buildClassList(profs, date, date, { includePlanned: true }) : [];
        const mine = items.filter((it: any) => {
            const ok = it.college ? sameCollege(c, it.college) : sameCollege(c, profs.find((p: any) => p.id === it.facultyId)?.location);
            if (!ok || seen.has(String(it._id))) return false;
            seen.add(String(it._id)); return true;
        });
        mine.sort((a: any, b: any) => String(a.facultyName || '').localeCompare(String(b.facultyName || '')) || String(a.timeStart || '').localeCompare(String(b.timeStart || '')));
        sheets.push({ college: c.name || c.id, rows: mine.map((it: any) => classRow(it)) });
    }
    return sheets;
}

export type DailyRunOptions = { at?: Date; date?: string; trigger?: string; force?: boolean; dryRun?: boolean };

export async function runDailyClassReports(opts: DailyRunOptions = {}) {
    const at = opts.at || new Date();
    let date = dailyReportDue(at);
    if (!date) {
        if (!opts.force) return { ran: false, reason: `Not a report time (Monday–Friday after 18:00 ${ACADEMIC_TZ}).` };
        date = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : zonedNow(at).ymd;
    }
    const oms: any[] = await Employee.find({ role: 'OM', status: { $ne: 'Inactive' }, isRemoved: { $ne: true } }).lean();

    if (opts.dryRun) {
        const list = [];
        for (const om of oms) {
            const sheets = await omDailySheets(om, date);
            list.push({ id: om.id, name: om.name, email: om.email, colleges: sheets.map(s => ({ college: s.college, ...sheetCounts(s.rows) })) });
        }
        return { ran: false, dryRun: true, date, oms: list };
    }

    const jobKey = `daily-class-report:${date}`;
    const claimed = await claim(JobRun, jobKey, { job: 'daily-class-report', trigger: opts.trigger || 'manual', startedAt: nowISO(), status: 'RUNNING' });
    if (!claimed) {
        const prev: any = await JobRun.findOne({ key: jobKey }).lean();
        return { ran: false, reason: 'Already ran for this day.', date, previous: prev ? { status: prev.status, startedAt: prev.startedAt, trigger: prev.trigger } : null };
    }
    const summary: Record<string, number> = {};
    const count = (s: string) => { summary[s] = (summary[s] || 0) + 1; };
    try {
        for (const om of oms) {
            try {
                const sheets = await omDailySheets(om, date);
                const total = sheets.reduce((n, s) => n + s.rows.length, 0);
                if (!total) { count('NO_CLASSES'); continue; }
                const email = String(om.email || '').trim();
                if (!EMAIL_RE.test(email) || email.toLowerCase().endsWith('@gog.com')) { count('NO_EMAIL'); continue; }
                const key = `DAILY_CLASS_REPORT:${om.id}:${date}`;
                const mine = await claim(ReminderLog, key, { type: 'DAILY_CLASS_REPORT', recipientId: om.id, recipientEmail: email, weekStartDate: date, status: 'SENDING', createdAt: nowISO(), details: { colleges: sheets.map(s => ({ college: s.college, ...sheetCounts(s.rows) })) } });
                if (!mine) { count('DUPLICATE'); continue; }
                const buf = await buildDailyWorkbook(sheets, date, om.name || om.id);
                const all = sheets.flatMap(s => s.rows);
                const c = sheetCounts(all);
                const tpl = getAcademicNotificationTemplate({
                    title: `Daily Class Report — ${dmy(date)} (${dayName(date)})`,
                    greeting: `Dear ${om.name || 'OM'},`,
                    intro: `Please find attached today's class report for your college${sheets.length > 1 ? 's' : ''} (one tab per college).`,
                    rows: [
                        ...sheets.map(s => { const k = sheetCounts(s.rows); return { label: s.college, value: `${k.total} class${k.total === 1 ? '' : 'es'} · ${k.submitted} submitted · ${k.pending} report pending` }; }),
                        { label: 'Total', value: `${c.total} class${c.total === 1 ? '' : 'es'} · ${c.submitted} submitted · ${c.pending} report pending · ${c.verified} verified` },
                    ],
                    note: c.pending ? `${c.pending} class report${c.pending === 1 ? ' is' : 's are'} still pending — please follow up with the professors.` : 'All class reports of today have been submitted.',
                    link: '/academic/verification', linkLabel: 'Open Class Verification', color: '#065f46',
                });
                const fileName = `Daily Class Report - ${dmy(date).replace(/\//g, '-')} - ${(om.name || om.id).replace(/[\\/:*?"<>|]+/g, '-')}.xlsx`;
                const res: any = await sendMailInternal({
                    to: email, subject: tpl.subject, html: tpl.html, noHrCc: true,
                    attachments: [{ filename: fileName, content: buf, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
                });
                const status = res?.success ? 'SENT' : 'FAILED';
                await ReminderLog.updateOne({ key }, { $set: { status, sentAt: nowISO(), error: status === 'FAILED' ? String(res?.error || 'Email could not be sent').slice(0, 300) : '' } });
                count(status);
            } catch (e: any) {
                console.error('[daily-class-report]', om?.id, e?.message);
                count('FAILED');
            }
        }
        await JobRun.updateOne({ key: jobKey }, { $set: { status: 'DONE', finishedAt: nowISO(), result: summary } });
        console.log(`[daily-class-report] ${date}: ${JSON.stringify(summary)}`);
        return { ran: true, date, ...summary };
    } catch (e: any) {
        await JobRun.updateOne({ key: jobKey }, { $set: { status: 'FAILED', finishedAt: nowISO(), error: String(e?.message || e).slice(0, 500) } });
        throw e;
    }
}