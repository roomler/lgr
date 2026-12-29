import type { RepositoryRegistry } from 'dal'
import type { IPayrollRun } from 'dal/entities'
import { getRepos } from '../context.js'
import { logger } from '../logger/logger.js'
import { seedPayrollElements } from './payroll/bg/elements.js'
import { calculateBgRun, generateBgPayslips, runDocument, type BgMonthInput } from './payroll/bg/run.service.js'

/** The run is not in a state to do this: a person can be told why. */
export class PayrollRunRefusedError extends Error {
  constructor(message: string, readonly code?: string) { super(message) }
}

const CALCULABLE = ['draft', 'calculated']
const CHANGED_MEANWHILE = 'The payroll run was changed meanwhile: open it again'

type Day = Date | string | null
/** What the run's form saves: its dates as the page writes them. */
export interface PayrollRunEdit { name?: string; period?: { from: Day; to: Day }; currency?: string }

const dayOf = (d: Day | undefined) => {
  const at = d ? new Date(d) : null
  return at && !Number.isNaN(at.getTime()) ? at.toISOString().slice(0, 10) : ''
}

/** #1814: what a run's amounts are calculated from and the run itself holds: its first and last day, and its currency. */
const basisOf = (of: { from?: Day; to?: Day; currency?: string } | undefined) => `${dayOf(of?.from)}|${dayOf(of?.to)}|${of?.currency ?? ''}`
const basisOfRun = (run: Pick<PayrollRunEdit, 'period' | 'currency'>) => basisOf({ ...run.period, currency: run.currency })

/** A write of a run lands only while the run still has the period and the currency it was read with. */
const asRead = (run: IPayrollRun, status: string[]) => ({
  status: { $in: status }, 'period.from': run.period?.from ?? null, 'period.to': run.period?.to ?? null, currency: run.currency ?? null,
})

const NO_AMOUNTS = { status: 'draft', items: [], sealedItems: [], totals: { grossPay: 0, totalDeductions: 0, netPay: 0, totalEmployerCost: 0, employeeCount: 0 } }
/** What the Bulgarian calculation leaves on a run. `periodCode` above all: it is read before the dates. */
const BG_FIELDS = ['engine', 'periodCode', 'source', 'parametersAsOf']

/**
 * What the run's form saves. Another period or currency, and the run has no amounts: it is a draft, to be calculated
 * again before it is approved (#1814). `run` is the run as the caller read it.
 */
export async function editPayrollRun(run: IPayrollRun, body: PayrollRunEdit, repos?: RepositoryRegistry): Promise<IPayrollRun> {
  const r = repos ?? getRepos()
  if (!CALCULABLE.includes(run.status)) throw new PayrollRunRefusedError('Can only edit draft or calculated payroll runs')
  const rebased = basisOfRun({ ...run, ...body }) !== basisOfRun(run)
  const updated = await r.payrollRuns.updateInOrg(run.id, run.orgId, { ...body, ...(rebased ? NO_AMOUNTS : {}) } as Partial<IPayrollRun>,
    asRead(run, CALCULABLE), rebased ? { unset: [...BG_FIELDS, 'calculatedFor'] } : {})
  if (!updated) throw new PayrollRunRefusedError(CHANGED_MEANWHILE)
  return updated
}

/**
 * The one calculation: the `/calculate` route runs this. A calculated run can be calculated again,
 * as long as nobody has approved it: that is how a corrected salary reaches a run before it is final.
 */
export async function calculatePayroll(payrollRunId: string, repos?: RepositoryRegistry, options: { inputs?: readonly BgMonthInput[] } = {}): Promise<IPayrollRun> {
  const r = repos ?? getRepos()
  const run = await r.payrollRuns.findById(payrollRunId)
  if (!run) throw new Error('Payroll run not found')
  if (!CALCULABLE.includes(run.status)) throw new PayrollRunRefusedError('Only draft or calculated payroll runs can be calculated')

  const orgId = run.orgId
  const org = await r.orgs.findById(orgId)
  if (!org) throw new Error('Organization not found')

  // FR-25 §6.4: the Bulgarian calculation, for an org that asked for it. Unset, nothing below changes.
  if (org.settings?.payroll?.engine === 'bg') {
    await seedPayrollElements(orgId)
    const { update } = await calculateBgRun(orgId, run, options.inputs)
    const calculated = await r.payrollRuns.updateInOrg(payrollRunId, orgId, { ...update, calculatedFor: { from: run.period.from, to: run.period.to, currency: update.currency } } as any, asRead(run, CALCULABLE))
    if (!calculated) throw new PayrollRunRefusedError(CHANGED_MEANWHILE)
    logger.info({ payrollRunId, employeeCount: update.totals.employeeCount }, 'Payroll calculated')
    return calculated
  }

  const employees = await r.employees.findMany({ orgId, status: 'active' } as any)
  // Read without the model's defaults: an org stored before these settings existed has none.
  const payrollConfig = org.settings?.payroll

  const items: any[] = []
  let totalGross = 0
  let totalDeductions = 0
  let totalNet = 0
  let totalEmployerCost = 0

  for (const emp of employees) {
    const baseSalary = emp.salary.baseSalary
    // FR-32.12 (D-5): the generic run computes no overtime, bonuses or allowances, and the run's form and its
    // payslips say so (`payroll.legacyNotComputed`). Computing them is a payroll decision of its own (FR-25);
    // the Bulgarian engine above takes them as inputs. The fields stay 0 in the stored item, as they always were.
    const overtimeHours = 0
    const overtimePay = 0
    const bonuses = 0
    const allowances = 0
    const grossPay = baseSalary

    // Calculate deductions
    const deductions: { type: string; name: string; amount: number }[] = []
    for (const ded of emp.deductions ?? []) {
      const amount = ded.amount || (ded.percentage ? grossPay * ded.percentage / 100 : 0)
      deductions.push({ type: ded.type, name: ded.name, amount })
    }
    const totalDed = deductions.reduce((sum, d) => sum + d.amount, 0)
    const netPay = grossPay - totalDed

    // Employer contributions
    const employerContributions = [
      { type: 'social_security', name: 'Social Security', amount: grossPay * (payrollConfig?.socialSecurityRate || 0) / 100 },
      { type: 'health_insurance', name: 'Health Insurance', amount: grossPay * (payrollConfig?.healthInsuranceRate || 0) / 100 },
      { type: 'pension', name: 'Pension Fund', amount: grossPay * (payrollConfig?.pensionRate || 0) / 100 },
    ].filter(c => c.amount > 0)
    const employerTotal = grossPay + employerContributions.reduce((sum, c) => sum + c.amount, 0)

    items.push({
      employeeId: emp.id,
      baseSalary,
      overtimeHours,
      overtimePay,
      bonuses,
      allowances,
      grossPay,
      deductions,
      totalDeductions: totalDed,
      netPay,
      employerContributions,
      totalEmployerCost: employerTotal,
    })

    totalGross += grossPay
    totalDeductions += totalDed
    totalNet += netPay
    totalEmployerCost += employerTotal
  }

  // Only while it can still be calculated, and for the period it was calculated for: an approval that got in first keeps
  // what it approved, and a changed period is not given these amounts.
  const updated = await r.payrollRuns.updateInOrg(payrollRunId, orgId, {
    items,
    totals: {
      grossPay: totalGross,
      totalDeductions,
      netPay: totalNet,
      totalEmployerCost,
      employeeCount: employees.length,
    },
    status: 'calculated',
    sealedItems: [],
    calculatedFor: { from: run.period.from, to: run.period.to, currency: run.currency },
  } as any, asRead(run, CALCULABLE), { unset: BG_FIELDS })
  if (!updated) throw new PayrollRunRefusedError(CHANGED_MEANWHILE)

  logger.info({ payrollRunId, employeeCount: employees.length }, 'Payroll calculated')
  return updated
}

export async function approvePayroll(payrollRunId: string, userId: string, repos?: RepositoryRegistry): Promise<IPayrollRun> {
  const r = repos ?? getRepos()
  const run = await r.payrollRuns.findById(payrollRunId)
  if (!run) throw new Error('Payroll run not found')
  if (run.status !== 'calculated') throw new PayrollRunRefusedError('Only calculated payroll runs can be approved')
  // #1814: also a run calculated before this was kept: nothing says which period its amounts are of.
  if (basisOf(run.calculatedFor) !== basisOfRun(run)) {
    throw new PayrollRunRefusedError('These amounts were not calculated for the period of this payroll run: calculate it again, then approve it', 'amounts_not_of_period')
  }

  // Claimed before the payslips: of two approvals at once, one makes them and the other is refused.
  const updated = await r.payrollRuns.updateInOrg(payrollRunId, run.orgId, {
    status: 'approved',
    approvedBy: userId,
    approvedAt: new Date(),
  } as any, asRead(run, ['calculated']))
  if (!updated) throw new PayrollRunRefusedError(CHANGED_MEANWHILE)

  // Generate payslips: one write, however many people the run pays.
  try {
    // FR-25 §3.10: under `bg` a payslip is sealed, from the run's sealed lines.
    if (updated.engine === 'bg') await generateBgPayslips(run.orgId, await runDocument(run.orgId, payrollRunId))
    else await r.payslips.createMany(updated.items.map((item) => ({
      orgId: run.orgId,
      payrollRunId: run.id,
      employeeId: item.employeeId,
      period: run.period,
      earnings: [
        { type: 'base_salary', description: 'Base Salary', amount: item.baseSalary },
        ...(item.overtimePay > 0
          ? [{ type: 'overtime', description: 'Overtime', amount: item.overtimePay, hours: item.overtimeHours }]
          : []),
      ],
      deductions: item.deductions.map((d: any) => ({ type: d.type, description: d.name || d.description, amount: d.amount })),
      grossPay: item.grossPay,
      totalDeductions: item.totalDeductions,
      netPay: item.netPay,
      yearToDate: { grossPay: item.grossPay, totalDeductions: item.totalDeductions, netPay: item.netPay },
      paymentMethod: 'bank_transfer',
      status: 'generated',
    })) as any)
  } catch (err) {
    // A run approved with no payslips could never be approved again. It goes back, whole.
    await r.payslips.deleteMany({ orgId: run.orgId, payrollRunId: run.id } as any)
    await r.payrollRuns.updateInOrg(payrollRunId, run.orgId, { status: 'calculated', approvedBy: null, approvedAt: null } as any, { status: 'approved' })
    throw err
  }

  logger.info({ payrollRunId }, 'Payroll approved and payslips generated')
  return updated
}
