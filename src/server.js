'use strict';

// The production Part 14B authority is established outside this application
// realm. scripts/start-production.sh starts the source-controlled launcher,
// which creates a fresh Node child and passes a one-use OS pipe proof to
// productionChild.js before this module or any application dependency loads.
//
// A direct require, `node src/server.js`, NODE_OPTIONS preload, or a forged
// CommonJS cache therefore cannot become the production composition root. The
// narrow Jest adapter is explicitly test-only and is removed from the launcher's
// allowlisted production environment.
const part14BParentFilename = module.parent && module.parent.filename;
const part14BSeparator = __dirname.indexOf('\\') === -1 ? '/' : '\\';
const part14BProductionParent = __dirname + part14BSeparator + 'productionChild.js';
const part14BDevelopmentParent = __dirname + part14BSeparator + 'developmentChild.js';
const part14BProductionLaunch = part14BParentFilename === part14BProductionParent &&
  process.env.NORTHSTAR_CANONICAL_CHILD === 'verified-os-pipe-v1';
const part14BTestAdapter = process.env.NODE_ENV === 'test' &&
  typeof process.env.JEST_WORKER_ID === 'string' && process.env.JEST_WORKER_ID.length > 0 &&
  process.env.NORTHSTAR_PART14B_TEST_ADAPTER === 'jest-mounted-v1';
const part14BDevelopmentLaunch = part14BParentFilename === part14BDevelopmentParent &&
  process.env.NODE_ENV === 'development' &&
  process.env.NORTHSTAR_DEVELOPMENT_CHILD === 'explicit-local-v1';
delete process.env.NORTHSTAR_CANONICAL_CHILD;
delete process.env.NORTHSTAR_DEVELOPMENT_CHILD;
if (!part14BProductionLaunch && !part14BTestAdapter && !part14BDevelopmentLaunch) {
  throw new Error('The fictional demo journey application composition is unavailable.');
}

const part14BRepositoryBootstrap = require('./commandCenter/demoRepository');
if (!part14BRepositoryBootstrap ||
    typeof part14BRepositoryBootstrap.consumeFictionalDemoJourney !== 'function') {
  throw new Error('The fictional demo journey application bootstrap is unavailable.');
}
const consumeFictionalDemoJourney =
  part14BRepositoryBootstrap.consumeFictionalDemoJourney;
let part14BBootstrapExtensionBlocked = false;
let part14BBootstrapReplacementBlocked = false;
try { part14BRepositoryBootstrap.part14BMutationProbe = true; } catch {
  part14BBootstrapExtensionBlocked = true;
}
try { part14BRepositoryBootstrap.consumeFictionalDemoJourney = null; } catch {
  part14BBootstrapReplacementBlocked = true;
}
if (!part14BBootstrapExtensionBlocked || !part14BBootstrapReplacementBlocked ||
    'part14BMutationProbe' in part14BRepositoryBootstrap ||
    part14BRepositoryBootstrap.consumeFictionalDemoJourney !== consumeFictionalDemoJourney) {
  throw new Error('The fictional demo journey application bootstrap is unavailable.');
}
const deliverFictionalDemoJourney = consumeFictionalDemoJourney();
const part14BRepositoryPath = require.resolve('./commandCenter/demoRepository');
const finalizedDemoRepositoryModule = require.cache[part14BRepositoryPath];
const finalizedDemoRepositoryApi = finalizedDemoRepositoryModule &&
  finalizedDemoRepositoryModule.exports;
let part14BApiExtensionBlocked = false;
let part14BExportsReplacementBlocked = false;
try { finalizedDemoRepositoryApi.part14BMutationProbe = true; } catch {
  part14BApiExtensionBlocked = true;
}
try { finalizedDemoRepositoryModule.exports = part14BRepositoryBootstrap; } catch {
  part14BExportsReplacementBlocked = true;
}
if (typeof deliverFictionalDemoJourney !== 'function' ||
    !finalizedDemoRepositoryModule || !finalizedDemoRepositoryApi ||
    !part14BApiExtensionBlocked || !part14BExportsReplacementBlocked ||
    'part14BMutationProbe' in finalizedDemoRepositoryApi ||
    finalizedDemoRepositoryModule.exports !== finalizedDemoRepositoryApi ||
    'deliverFictionalDemoJourney' in finalizedDemoRepositoryApi ||
    'consumeFictionalDemoJourney' in finalizedDemoRepositoryApi) {
  throw new Error('The fictional demo journey application authority is unavailable.');
}

/**
 * Northstar Solutions — AI Office Manager Platform
 * 
 * Full-stack application with:
 * - Marketing site & contractor dashboard
 * - Real contractor auth (passwords + JWT)
 * - AI Office Manager pipeline (Retell AI webhooks)
 * - Lead capture, notifications, sheets sync
 * - Calendar scheduling
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const config = require('./config');
const apiRoutes = require('./routes/api');
const businessProfileRoutes = require('./routes/businessProfile');
const voiceRoutes = require('./routes/voice');
const voiceWebhook = require('./voice/webhook');
const { createRetellWebhookBoundaryRouter } = require('./routes/retellWebhookBoundary');
const { createCanonicalRouter, createCompatibilityRouter } = require('./routes/canonicalPolaris');
const { createLearningRouter } = require('./routes/learning');
const { createForecastPriceHistoryRouter } = require('./routes/forecastPriceHistory');
const { createForecastFeaturesRouter } = require('./routes/forecastFeatures');
const { createForecastDemandSourcesRouter } = require('./routes/forecastDemandSources');
const { createForecastDeterministicBaselinesRouter } =
  require('./routes/forecastDeterministicBaselines');
const { createForecastCalibratedRangesRouter } =
  require('./routes/forecastCalibratedRanges');
const { createForecastNamedPipelineScenariosRouter } =
  require('./routes/forecastNamedPipelineScenarios');
const { createForecastPipelineSensitivitiesRouter } =
  require('./routes/forecastPipelineSensitivities');
const { createForecastTimelinesRouter } = require('./routes/forecastTimelines');
const { createForecastMonthlyKpisRouter } = require('./routes/forecastMonthlyKpis');
const { createForecastDrilldownsRouter } = require('./routes/forecastDrilldowns');
const { createForecastDecisionSupportRouter } = require('./routes/forecastDecisionSupport');
const { createForecastSettingsRouter } = require('./routes/forecastSettings');
const { createForecastRunsRouter } = require('./routes/forecastRuns');
const { createForecastHandoffsRouter } = require('./routes/forecastHandoffs');
const { createForecastPaidJourneyRouter } = require('./routes/forecastPaidJourney');
const { createCustomerFinancialBillingIdentityRouter } =
  require('./routes/customerFinancialBillingIdentity');
const { createCustomerFinancialEditableEstimateRouter } =
  require('./routes/customerFinancialEditableEstimate');
const { createCustomerFinancialPaymentProviderRouter } =
  require('./routes/customerFinancialPaymentProvider');
const { createCustomerFinancialProviderConnectionRouter } =
  require('./routes/customerFinancialProviderConnection');
const { createCustomerFinancialProviderLifecycleRouter } =
  require('./routes/customerFinancialProviderLifecycle');
const { createCustomerFinancialProviderRetentionRouter } =
  require('./routes/customerFinancialProviderRetention');
const { createCustomerFinancialProviderRecoveryRouter } =
  require('./routes/customerFinancialProviderRecovery');
const { createCustomerFinancialProviderEventReceiptRouter } =
  require('./routes/customerFinancialProviderEventReceipt');
const { createCustomerFinancialProviderEventNormalizationRouter } =
  require('./routes/customerFinancialProviderEventNormalization');
const { createCustomerFinancialReceivablesRouter } =
  require('./routes/customerFinancialReceivables');
const { createCustomerFinancialCollectionReviewRouter } =
  require('./routes/customerFinancialCollectionReview');
const { createCustomerFinancialCollectionHandoffRouter } =
  require('./routes/customerFinancialCollectionHandoff');
const { createCustomerFinancialReportingRouter, rejectCustomerFinancialReportingReadBody } =
  require('./routes/customerFinancialReporting');
const { createCustomerFinancialPaymentCashReportingRouter,
  rejectCustomerFinancialPaymentCashReportingReadBody } =
  require('./routes/customerFinancialPaymentCashReporting');
const { createCustomerFinancialDownstreamReportingRouter,
  rejectCustomerFinancialDownstreamReportingBody } =
  require('./routes/customerFinancialDownstreamReporting');
const { reportingPart12AcceptanceBoundary } =
  require('./middleware/reportingPart12AcceptanceBoundary');
const { providerLifecycleHealthBoundary } =
  require('./middleware/providerLifecycleHealthBoundary');
const { providerLifecycleRetentionBoundary } =
  require('./middleware/providerLifecycleRetentionBoundary');
const { providerLifecycleRecoveryBoundary } =
  require('./middleware/providerLifecycleRecoveryBoundary');
const { providerLifecycleAcceptanceBoundary } =
  require('./middleware/providerLifecycleAcceptanceBoundary');
const { paidTenantJourneyAcceptanceBoundary } =
  require('./middleware/paidTenantJourneyAcceptanceBoundary');
const { financialLifecycleRecoveryAcceptanceBoundary } =
  require('./middleware/financialLifecycleRecoveryAcceptanceBoundary');
const { customerFinancialUnsupportedBoundary, customerFinancialParserError,
  customerFinancialNotFound } =
  require('./middleware/customerFinancialUnsupportedBoundary');
const { fictionalDemoJourneyAcceptanceBoundary } =
  require('./middleware/fictionalDemoJourneyAcceptanceBoundary');
const { createCustomerFinancialProviderAcceptanceRouter } =
  require('./routes/customerFinancialProviderAcceptance');
const { createForecastTransitionCohortsRouter } =
  require('./routes/forecastTransitionCohorts');
const { createForecastCurrentBacklogRouter } =
  require('./routes/forecastCurrentBacklog');
const { createForecastDemandToScheduleRouter } =
  require('./routes/forecastDemandToSchedule');
const { createForecastWorkloadCapacityRouter } =
  require('./routes/forecastWorkloadCapacity');
const { createForecastConstrainedCapacityRouter } =
  require('./routes/forecastConstrainedCapacity');
const { createForecastCapacityAdvisoryRouter } =
  require('./routes/forecastCapacityAdvisory');
const { createForecastPipelineScenariosRouter } =
  require('./routes/forecastPipelineScenarios');
const { createForecastRevenueCashOutlookRouter } =
  require('./routes/forecastRevenueCashOutlook');
const { createForecastCostRiskOutlookRouter } =
  require('./routes/forecastCostRiskOutlook');
const { createForecastLaborCostRouter } = require('./routes/forecastLaborCost');
const { createForecastMaterialCostRouter } = require('./routes/forecastMaterialCost');
const { createForecastMaterialDemandRiskRouter } =
  require('./routes/forecastMaterialDemandRisk');
const { createForecastAssetUtilizationRiskRouter } =
  require('./routes/forecastAssetUtilizationRisk');
const { createForecastRouteLoadRiskRouter } =
  require('./routes/forecastRouteLoadRisk');
const { createForecastEquipmentTravelCostRouter } =
  require('./routes/forecastEquipmentTravelCost');
const { createForecastOverheadCashRouter } = require('./routes/forecastOverheadCash');
const { createOperatingCostSchedulesRouter } = require('./routes/operatingCostSchedules');
const { createForecastOperatingProfitRouter } = require('./routes/forecastOperatingProfit');
const { createOperatingProfitPolicyRouter } = require('./routes/operatingProfitPolicy');
const { createForecastCustomerOpportunityOutlookRouter } =
  require('./routes/forecastCustomerOpportunityOutlook');
const { createProductionOpenAIRuntime } = require('./polaris/openaiRuntime');
const { createProviderUsageLedger } = require('./polaris/providerLedger');
const { recommendationBodyBoundary } = require('./scheduling/recommendationHttpBoundary');
const { approvalBodyBoundary } = require('./scheduling/approvalHttpBoundary');
const { estimateDecisionBodyBoundary } = require('./estimating/httpBoundary');
const { executionBodyBoundary } = require('./operations/httpBoundary');
const { equipmentBodyBoundary } = require('./equipment/httpBoundary');
const { customerEstimateDeliveryBodyBoundary } = require('./estimating/customerEstimateDeliveryHttpBoundary');
const { createCustomerEstimateDeliveryRouter, mountCustomerEstimatePage } = require('./routes/customerEstimateDelivery');
const { createEquipmentRouter } = require('./routes/equipment');
const { createLegacyAuthorityRetirementRouter } = require('./routes/legacyAuthorityRetirement');
const canonicalLeadsRoutes = require('./routes/canonicalLeads');
const { createAuthRouter } = require('./routes/auth');
const { AccountService } = require('./accounts/service');
const { createProductionTransactionalEmail } = require('./email/transactional');
const { AccountEmailOutboxWorker } = require('./email/outbox');
const accountRoutes = require('./routes/account');
const { createEnterpriseContextRouter } = require('./routes/enterpriseContext');
const { createEnterpriseLocationsRouter } = require('./routes/enterpriseLocations');
const { locationBodyBoundary } = require('./enterprise/locationHttpBoundary');
const { createEnterpriseRolesRouter } = require('./routes/enterpriseRoles');
const { customRoleBodyBoundary } = require('./enterprise/customRoleHttpBoundary');
const { createEnterpriseAssignmentsRouter } = require('./routes/enterpriseAssignments');
const { assignmentBodyBoundary } = require('./enterprise/assignmentHttpBoundary');
const { createEnterpriseDelegationsRouter } = require('./routes/enterpriseDelegations');
const { delegationBodyBoundary } = require('./enterprise/delegationHttpBoundary');
const { createEnterpriseAssuranceRouter } = require('./routes/enterpriseAssurance');
const { assuranceBodyBoundary } = require('./enterprise/assuranceHttpBoundary');
const { createEnterpriseRecoveryRouter } = require('./routes/enterpriseRecovery');
const { recoveryBodyBoundary } = require('./enterprise/recoveryHttpBoundary');
const { createEnterpriseRegionsRouter } = require('./routes/enterpriseRegions');
const { regionBodyBoundary } = require('./enterprise/regionHttpBoundary');
const { createEnterpriseRegionalReadModelRouter } = require('./routes/enterpriseRegionalReadModel');
const { regionalReadBodyBoundary } = require('./enterprise/regionalReadHttpBoundary');
const { createEnterpriseRegionalExplanationsRouter } = require('./routes/enterpriseRegionalExplanations');
const { regionalExplanationBodyBoundary } = require('./enterprise/regionalExplanationHttpBoundary');
const { createMapPreferencesRouter } = require('./routes/mapPreferences');
const { WorkforceService } = require('./workforce/service');
const { createWorkforceRouter } = require('./routes/workforce');
const { createWorkProfileRouter } = require('./routes/workProfile');
const { AssetCatalogueService } = require('./assets/service');
const { createAssetCatalogueRouter } = require('./routes/assets');
const { createIntegrationStatusRouter } = require('./routes/integrationStatus');
const { createCommandCenterRouter } = require('./routes/commandCenter');
const { createTodayRouter } = require('./routes/today');
const { createKnowledgeManagementRouter } = require('./routes/knowledgeManagement');
const { createSupportRouter } = require('./routes/support');
const { createFieldExecutionsRouter } = require('./routes/fieldExecutions');
const { createOperationalOverviewRouter } = require('./routes/operationalOverview');
const { createAutomationCenterRouter } = require('./routes/automationCenter');
const { mountInvestorForecast } = require('./routes/investorForecast');
const { SupportCaseOutboxWorker } = require('./support/outbox');
const { DemoCommandCenterHousekeepingWorker } = require('./commandCenter/demoRepository');
const { HomepageDemoAdmissionHousekeepingWorker } = require('./services/homepageDemoAdmission');
const { CapacityAdvisoryContinuationWorker } =
  require('./services/capacityAdvisoryContinuationWorker');
const commandCenterContract = require('../public/js/command-center-contract');
const db = require('./db');
const cache = require('./cache/client');
const audit = require('./audit/client');
const { errorHandler, notFound } = require('./middleware/errorHandler');
const { securityHeaders, corsOptions } = require('./middleware/security');
const { correlationId, auditLogger } = require('./middleware/auditLog');

const app = express();
const PORT = config.port || 3000;

// Trust only loopback/link-local/private proxy peers so req.ip resolves the
// nearest untrusted client address without accepting spoofed forwarding from a
// direct public peer.
app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);

// Middleware
// Part 12D owns its exact GET-only paid/demo acceptance paths before CORS and
// body parsing so unsupported methods and framed bodies share one private,
// non-reflective denial boundary.
app.use(reportingPart12AcceptanceBoundary);
// Part 14B owns one exact account-free fictional journey read. Its full
// method/body composition is rejected before CORS, parsing, admission or any
// demo/paid source read.
app.use(fictionalDemoJourneyAcceptanceBoundary);
// Part 14D owns never-mounted financial action namespaces before CORS,
// correlation and body parsing so no rejected path or payload can be reflected.
app.use(customerFinancialUnsupportedBoundary);
app.use(cors(corsOptions));
// Part 13A owns the complete method/body composition for its exact private
// read after GET-only CORS has narrowed browser policy and before body parsing.
app.use(providerLifecycleHealthBoundary);
// Part 13B owns the complete method/body composition for its exact private
// retention read before body parsing or any authenticated source access.
app.use(providerLifecycleRetentionBoundary);
// Part 13C owns exact provider-recovery method/body composition before body
// parsing, authentication, throttling or source reads.
app.use(providerLifecycleRecoveryBoundary);
// Part 13D owns exact provider-lifecycle acceptance method/body composition
// before parsing, authentication, throttling or source reads.
app.use(providerLifecycleAcceptanceBoundary);
// Part 14A composes its exact paid provider-disabled acceptance read before
// parsing so scalar, malformed and framed bodies can never reach auth/source.
app.use(paidTenantJourneyAcceptanceBoundary);
// Part 14C owns the exact integrated recovery acceptance read before body
// parsing so framed or unsupported requests cannot reach authentication or sources.
app.use(financialLifecycleRecoveryAcceptanceBoundary);
app.use(correlationId);
// The two signed Retell entry points must receive bounded raw bytes before the
// global JSON parser. The boundary router owns only those exact paths.
app.use(createRetellWebhookBoundaryRouter());
app.use(require('./routes/connectedCall').createConnectedCallRouter({getPool:()=>db.getPool()}));
// Mission 22 Part 3 recommendations are a read-only, non-capability POST with
// an exact 64 KiB unambiguous JSON contract. Own its received bytes before the
// broader application parser consumes the stream.
app.use(recommendationBodyBoundary);
// Mission 22 Part 4 human preview/approval endpoints own exact, bounded,
// unambiguous bytes before the broader application parser. The preview is
// evidence only and never a bearer capability.
app.use(approvalBodyBoundary);
app.use(estimateDecisionBodyBoundary);
// Mission 23 Part 2 field-execution mutations own exact, bounded,
// unambiguous bytes before the broader application parser consumes them.
app.use(executionBodyBoundary);
app.use(locationBodyBoundary);
app.use(customRoleBodyBoundary);
app.use(assignmentBodyBoundary);
app.use(delegationBodyBoundary);
app.use(assuranceBodyBoundary);
app.use(recoveryBodyBoundary);
app.use(regionBodyBoundary);
app.use(regionalReadBodyBoundary);
app.use(regionalExplanationBodyBoundary);
app.use(equipmentBodyBoundary);
app.use(customerEstimateDeliveryBodyBoundary);
// The exact Part 12 reporting reads accept no request body. Reject framed bytes
// before the global JSON parser can parse or reflect malformed/scalar payloads.
app.use(rejectCustomerFinancialReportingReadBody);
app.use(rejectCustomerFinancialPaymentCashReportingReadBody);
app.use(rejectCustomerFinancialDownstreamReportingBody);
app.use(express.json({
  limit: '1mb',
  verify(req, _res, buffer) {
    req.rawBody = buffer.toString();
  },
}));
app.use(customerFinancialParserError);
app.use(securityHeaders);
app.use(auditLogger);

// Deliberately unlisted, direct-link-only investor forecast. This exact route
// owns the self-contained calculator policy before ordinary page routing.
mountInvestorForecast(app);

// Static assets (CSS, JS)
app.use('/css', express.static('public/css'));
// The navigation contract and renderer must always be loaded as one release.
// A stale contract paired with a newer demo workspace intentionally fails
// closed, so these two small assets must never outlive the HTML that names
// their release URL.
app.get(['/js/command-center-contract.js', '/js/nav-component.js', '/js/demo-runtime.js'], (_req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  next();
});
app.use('/js', express.static('public/js'));
app.use('/assets', express.static('public/assets'));
app.get('/site.webmanifest', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'site.webmanifest'));
});

// Frontend page routes
const pages = {
  '/': 'public/index.html',
  '/login': 'public/login.html',
  '/signup': 'public/signup.html',
  '/verify-email': 'public/verify-email.html',
  '/forgot-password': 'public/forgot-password.html',
  '/reset-password': 'public/reset-password.html',
  '/accept-invitation': 'public/accept-invitation.html',
  '/account/pending': 'public/account/pending.html',
  '/dashboard': 'public/demo-dashboard.html',
  '/dashboard/today': 'public/dashboard/today.html',
  '/dashboard/my-work-profile': 'public/dashboard/my-work-profile.html',
  '/dashboard/work-profile-reviews': 'public/dashboard/work-profile-reviews.html',
  '/dashboard/work': 'public/dashboard/work.html',
  '/dashboard/operations': 'public/dashboard/operations.html',
  '/dashboard/automation': 'public/dashboard/automation.html',
  '/dashboard/learning-center': 'public/dashboard/learning-center.html',
  '/dashboard/completion-review': 'public/dashboard/completion-review.html',
  '/dashboard/executive-brief': 'public/dashboard/executive-brief.html',
  '/dashboard/leads': 'public/dashboard/leads.html',
  '/dashboard/communications': 'public/dashboard/communications.html',
  '/dashboard/calendar': 'public/dashboard/calendar.html',
  '/dashboard/team': 'public/dashboard/team.html',
  '/dashboard/business-profile': 'public/dashboard/business-profile.html',
  '/dashboard/settings': 'public/dashboard/settings.html',
  '/dashboard/permissions': 'public/dashboard/permissions.html',
  '/dashboard/regional': 'public/dashboard/regional.html',
  '/dashboard/integrations': 'public/dashboard/integrations.html',
  '/dashboard/lead': 'public/dashboard/lead.html',
  '/dashboard/polaris': 'public/dashboard/polaris.html',
  '/dashboard/report-a-bug': 'public/dashboard/report-a-bug.html',
  '/contact': 'public/contact.html',
  '/faq': 'public/faq.html',
  '/privacy': 'public/privacy.html',
  '/terms': 'public/terms.html',
  '/refund': 'public/refund.html',
  '/legal': 'public/legal.html',
  '/admin': 'public/admin.html',
  '/preview-dark': 'public/previews/dark.html',
  '/preview-light': 'public/previews/light.html',
};

// Every account-free destination mounts the same established page shell and
// browser modules as its paid counterpart. DemoRuntime changes only authority,
// routes, and transport; it never replaces these pages with a generic renderer.
const demoPageFiles = Object.freeze({
  'command-center': 'public/demo-dashboard.html',
  polaris: 'public/dashboard/polaris.html',
  leads: 'public/dashboard/leads.html',
  communications: 'public/dashboard/communications.html',
  calendar: 'public/dashboard/calendar.html',
  operations: 'public/dashboard/operations.html',
  'automation-center': 'public/dashboard/automation.html',
  'learning-center': 'public/dashboard/learning-center.html',
  team: 'public/dashboard/team.html',
  'business-profile': 'public/dashboard/business-profile.html',
  settings: 'public/dashboard/settings.html',
  integrations: 'public/dashboard/integrations.html',
});
for (const destination of commandCenterContract.ROUTES) {
  pages[destination.demoPath] = demoPageFiles[destination.id];
}
pages['/demo/completion-review']='public/dashboard/completion-review.html';
// The shared permissions shell explicitly withholds private enterprise
// administration in the account-free demo; it never uses paid API authority.
pages['/demo/permissions']='public/dashboard/permissions.html';
// The shared regional shell classifies every demo namespace alias before
// loading any paid session/navigation module or requesting private evidence.
pages['/demo/regional']='public/dashboard/regional.html';

// Redirect old /dashboard/calls to /dashboard/communications
app.get('/dashboard/calls', (req, res) => {
  res.redirect(301, '/dashboard/communications');
});

// The standalone Contractor Command Center is the only paid dashboard shell.
app.get('/dashboard/legacy', (_req, res) => {
  res.redirect(301, '/dashboard');
});

// Preserve old bookmarks while keeping one canonical account-free Command Center URL.
app.get('/demo-dashboard', (_req, res) => {
  res.redirect(301, '/demo');
});

// Preserve old bookmarks while keeping AI and phone configuration in their
// single canonical editors.
app.get('/dashboard/ai-settings', (_req, res) => {
  res.redirect(301, '/dashboard/settings#ai-settings');
});
app.get('/demo/ai-settings', (_req, res) => {
  res.redirect(301, '/demo/settings#ai-settings');
});
app.get('/dashboard/my-number', (_req, res) => {
  res.redirect(301, '/dashboard/business-profile?section=company#business-number');
});
app.get('/demo/my-number', (_req, res) => {
  res.redirect(301, '/demo/business-profile?section=company#business-number');
});

Object.entries(pages).forEach(([route, file]) => {
  app.get(route, (req, res) => {
    res.sendFile(path.join(__dirname, '..', file));
  });
});
mountCustomerEstimatePage(app);

// --- PostgreSQL Account and Session Authority ---
// Public signup and recovery commit their bounded email work to PostgreSQL.
// Provider configuration controls only the independent outbox worker.
const productionTransactionalEmail = createProductionTransactionalEmail(process.env);
const productionAccountService = new AccountService(undefined, {
  transactionalEmail: productionTransactionalEmail,
});
const productionWorkforceService = new WorkforceService(undefined, {
  transactionalEmail: productionTransactionalEmail,
});
const productionEmailOutboxWorker = new AccountEmailOutboxWorker({
  transactionalEmail: productionTransactionalEmail,
});
const productionSupportCaseOutboxWorker = new SupportCaseOutboxWorker({
  transactionalEmail: productionTransactionalEmail,
  supportRecipient: config.support.recipient,
});
const productionDemoHousekeepingWorker = new DemoCommandCenterHousekeepingWorker();
// No reviewed live acquisition adapter is enabled by this local integration.
const productionTaxResearchWorker = new (require('./estimating/taxResearchWorker').TaxResearchWorker)({getPool:()=>db.getPool(), acquire:require('./estimating/taxSourceBinding').createProductionTaxAcquisition(process.env)});
app.locals.taxAcquisitionStatus = require('./estimating/taxSourceBinding').createTaxAcquisitionStatus(process.env,{getAcquire:()=>productionTaxResearchWorker.acquire});
const productionTaxPreparationWorker = new (require('./estimating/taxPreparationWorker').TaxPreparationWorker)({getPool:()=>db.getPool(),onPrepared:org=>productionTaxResearchWorker.enqueue(org)});
const productionHomepageDemoAdmissionHousekeepingWorker = new HomepageDemoAdmissionHousekeepingWorker();
const productionCapacityAdvisoryContinuationWorker = new CapacityAdvisoryContinuationWorker({
  getPool: () => db.getPool(),
});
const productionPolarisRuntime = createProductionOpenAIRuntime(process.env);
app.locals.connectedCallGenerate=require('./polaris/callGenerationBinding').createProductionCallGenerate(process.env,{getPool:()=>db.getPool(),runtime:productionPolarisRuntime});
// A separate, reviewed activation is required for publicly funded generation.
// Local tests inject a transport on their own Express application only.
app.locals.demoGroundedRuntime = process.env.POLARIS_DEMO_GENERATION_ENABLED === 'true' ? productionPolarisRuntime : null;
const productionPolarisUsageLedger = createProviderUsageLedger({
  poolProvider: function () { return db.getPool(); },
});
app.locals.workforceService = productionWorkforceService;
app.locals.assetCatalogueService = new AssetCatalogueService();
app.use('/api/auth', createAuthRouter({
  service: productionAccountService,
}));
app.use('/api/account/map-preferences', createMapPreferencesRouter());
app.use('/api/account', accountRoutes);
app.use('/api/enterprise/context', createEnterpriseContextRouter());
app.use('/api/enterprise/locations', createEnterpriseLocationsRouter());
app.use('/api/enterprise/roles', createEnterpriseRolesRouter());
app.use('/api/enterprise/assignments', createEnterpriseAssignmentsRouter());
app.use('/api/enterprise/delegations', createEnterpriseDelegationsRouter());
app.use('/api/enterprise/assurance', createEnterpriseAssuranceRouter());
app.use('/api/enterprise/recovery', createEnterpriseRecoveryRouter());
app.use('/api/enterprise/regions', createEnterpriseRegionsRouter());
app.use('/api/enterprise/regional', createEnterpriseRegionalReadModelRouter());
app.use('/api/enterprise/regional', createEnterpriseRegionalExplanationsRouter());
app.use('/api/workforce', createWorkforceRouter());
app.use('/api/work-profiles', createWorkProfileRouter());
// The normalized catalogue owns only /api/assets. It must precede the broad
// legacy retirement router; /api/v1/assets remains retired.
app.use('/api/assets', createAssetCatalogueRouter());
app.use('/api/equipment', createEquipmentRouter({
  extractIdentifiers: require('./equipment/provider').createEquipmentExtractor(productionPolarisRuntime, productionPolarisUsageLedger),
}));

// Legacy demo credential minting is retired. Canonical demo access requires a
// separately provisioned account attached to canonical_demo_authority.
app.get('/demo-login', (_req, res) => res.redirect(302, '/login?demo=retired'));

function legacyAdminDisabled(req, res) {
  return res.status(410).json({
    error: 'Legacy administrative authentication is disabled',
    code: 'legacy_admin_disabled',
    requestId: req.requestId || 'unavailable',
  });
}
app.all('/api/admin/login', legacyAdminDisabled);
app.all('/api/admin/users', legacyAdminDisabled);

// ── /api/v1/* routes — registered BEFORE /api to avoid interception by apiRoutes' global requireAuth
const simulationsRoutes = require('./routes/simulations');
app.use('/api/v1/command-center', createCommandCenterRouter());
app.use('/api/v1/today', createTodayRouter());
app.use('/api/v1/operational-overview', createOperationalOverviewRouter());
app.use('/api/v1/automation-center', createAutomationCenterRouter());
app.use('/api/v1/learning', createLearningRouter());
app.use('/api/v1/forecast/price-history', createForecastPriceHistoryRouter());
app.use('/api/v1/forecast/booking-reviews',
  require('./routes/forecastBookingReviews').createForecastBookingReviewsRouter());
app.use('/api/v1/forecast/features', createForecastFeaturesRouter());
app.use('/api/v1/forecast/demand-sources', createForecastDemandSourcesRouter());
app.use('/api/v1/forecast/deterministic-baselines',
  createForecastDeterministicBaselinesRouter());
app.use('/api/v1/forecast/calibrated-ranges',
  createForecastCalibratedRangesRouter());
app.use('/api/v1/forecast/named-pipeline-scenarios',
  createForecastNamedPipelineScenariosRouter());
app.use('/api/v1/forecast/pipeline-sensitivities',
  createForecastPipelineSensitivitiesRouter());
app.use('/api/v1/forecast/timelines', createForecastTimelinesRouter());
app.use('/api/v1/forecast/monthly-kpis', createForecastMonthlyKpisRouter());
app.use('/api/v1/forecast/drilldowns', createForecastDrilldownsRouter());
app.use('/api/v1/forecast/decision-support', createForecastDecisionSupportRouter());
app.use('/api/v1/forecast/settings', createForecastSettingsRouter());
app.use('/api/v1/forecast/runs', createForecastRunsRouter());
app.use('/api/v1/forecast/handoffs', createForecastHandoffsRouter());
app.use('/api/v1/forecast/paid-journey', createForecastPaidJourneyRouter());
app.use('/api/v1/customer-financial/billing-identities',
  createCustomerFinancialBillingIdentityRouter());
app.use('/api/v1/customer-financial/editable-estimates',
  createCustomerFinancialEditableEstimateRouter());
app.use('/api/v1/customer-financial/payment-provider/connection',
  createCustomerFinancialProviderConnectionRouter());
app.use('/api/v1/customer-financial/payment-provider/lifecycle-health',
  createCustomerFinancialProviderLifecycleRouter());
app.use('/api/v1/customer-financial/payment-provider/lifecycle-retention',
  createCustomerFinancialProviderRetentionRouter());
app.use('/api/v1/customer-financial/payment-provider/lifecycle-recovery',
  createCustomerFinancialProviderRecoveryRouter());
app.use('/api/v1/customer-financial/payment-provider/lifecycle-acceptance',
  createCustomerFinancialProviderAcceptanceRouter());
app.use('/api/v1/customer-financial/payment-provider/event-receipt',
  createCustomerFinancialProviderEventReceiptRouter());
app.use('/api/v1/customer-financial/payment-provider/event-normalization',
  createCustomerFinancialProviderEventNormalizationRouter());
app.use('/api/v1/customer-financial/payment-provider',
  createCustomerFinancialPaymentProviderRouter());
app.use('/api/v1/customer-financial/receivables',
  createCustomerFinancialReceivablesRouter());
app.use('/api/v1/customer-financial/collection-review',
  createCustomerFinancialCollectionReviewRouter());
app.use('/api/v1/customer-financial/collection-handoff',
  createCustomerFinancialCollectionHandoffRouter());
app.use('/api/v1/customer-financial/reporting',
  createCustomerFinancialReportingRouter());
app.use('/api/v1/customer-financial/reporting',
  createCustomerFinancialPaymentCashReportingRouter());
app.use('/api/v1/customer-financial/reporting',
  createCustomerFinancialDownstreamReportingRouter());
app.use('/api/v1/forecast/transition-cohorts', createForecastTransitionCohortsRouter());
app.use('/api/v1/forecast/current-backlog', createForecastCurrentBacklogRouter());
app.use('/api/v1/forecast/demand-to-schedule', createForecastDemandToScheduleRouter());
app.use('/api/v1/forecast/workload-capacity', createForecastWorkloadCapacityRouter());
app.use('/api/v1/forecast/constrained-capacity', createForecastConstrainedCapacityRouter());
app.use('/api/v1/forecast/capacity-advice', createForecastCapacityAdvisoryRouter());
app.use('/api/v1/forecast/pipeline-scenarios', createForecastPipelineScenariosRouter());
app.use('/api/v1/forecast/revenue-cash-outlook', createForecastRevenueCashOutlookRouter());
app.use('/api/v1/forecast/cost-risk-outlook', createForecastCostRiskOutlookRouter());
app.use('/api/v1/forecast/labor-cost', createForecastLaborCostRouter());
app.use('/api/v1/forecast/material-cost', createForecastMaterialCostRouter());
app.use('/api/v1/forecast/material-demand-risk', createForecastMaterialDemandRiskRouter());
app.use('/api/v1/forecast/asset-utilization-risk', createForecastAssetUtilizationRiskRouter());
app.use('/api/v1/forecast/route-load-risk', createForecastRouteLoadRiskRouter());
app.use('/api/v1/forecast/equipment-travel-cost', createForecastEquipmentTravelCostRouter());
app.use('/api/v1/forecast/overhead-cash', createForecastOverheadCashRouter());
app.use('/api/v1/forecast/operating-profit', createForecastOperatingProfitRouter());
app.use('/api/v1/forecast/customer-opportunity-outlook',
  createForecastCustomerOpportunityOutlookRouter());
app.use('/api/v1/forecast/reporting-windows',
  require('./routes/forecastReportingWindows').createForecastReportingWindowsRouter());
app.use('/api/v1', simulationsRoutes);
app.use('/api/public', createCustomerEstimateDeliveryRouter());
app.use('/api/v1/canonical', createCanonicalRouter({
  assistantRuntime: productionPolarisRuntime,
  assistantUsageLedger: productionPolarisUsageLedger,
}));
// Canonical compatibility routes precede legacy dashboard/public routers so
// supported reads cannot be shadowed by unscoped file-era handlers.
app.use('/api/v1', createCompatibilityRouter());
// Specific downstream routers precede the broad dashboard router. This keeps
// its router-wide authentication from touching paths it does not own.
app.use('/api/v1/business-profile/operating-cost-schedules', createOperatingCostSchedulesRouter());
app.use('/api/v1/business-profile/operating-profit-policy', createOperatingProfitPolicyRouter());
app.use('/api/v1/business-profile', businessProfileRoutes);
app.use('/api/v1/knowledge-management', createKnowledgeManagementRouter());
app.use('/api/v1/voice', voiceRoutes);
app.use('/api/v1/integrations', createIntegrationStatusRouter());
app.use('/api/v1/support', createSupportRouter());
app.use('/api/v1/field-executions', createFieldExecutionsRouter());
app.use('/api/v1', createLegacyAuthorityRetirementRouter());

// The Part 14B handler is registered by the canonical application root from
// its private startup capture. routes/demo and demoRepository expose no
// operation, factory, token, pool or callback that can grant this authority.
app.get('/api/demo/customer-financial/invoice-drafts/:estimateId/part14b-acceptance',
  async function mountedFictionalDemoJourney(req, res) {
    res.set('Cache-Control', 'private, no-store');
    res.vary('Cookie');
    try {
      await deliverFictionalDemoJourney(req, res);
      return undefined;
    } catch (error) {
      if (res.headersSent || res.writableEnded || res.destroyed) return undefined;
      const known = error && Number.isInteger(error.status) && typeof error.code === 'string';
      const status = known ? error.status : 503;
      return res.status(status).json({
        success: false,
        requestId: req.requestId || req.correlationId || 'unavailable',
        error: {
          code: known ? String(error.code).toLowerCase() : 'demo_command_center_unavailable',
          message: known && status < 500 ? error.message :
            'The isolated account-free demo is temporarily unavailable.',
        },
      });
    }
  });

// Canonical /api lead adapters precede the file-era router. The compatibility
// router authenticates only paths it owns, so public webhooks still fall through.
app.use('/api', canonicalLeadsRoutes);
app.use('/api', createCompatibilityRouter());
app.use('/api', createLegacyAuthorityRetirementRouter());
// API routes (global requireAuth applies to all remaining /api/* routes)
app.use('/api', apiRoutes);

// Preserve one fixed private denial for every raw or canonicalized unmatched
// customer-financial path. The early boundary's private classification avoids
// relying on Express's literal mount semantics here.
app.use(customerFinancialNotFound);

// 404 + error handler (single instances)
app.use(notFound);
app.use(errorHandler);

// Start server
async function start(options) {
  config.validateRuntime();
  const listenHost = options && options.host ? String(options.host) : null;
  if (listenHost && listenHost !== '127.0.0.1' && listenHost !== '::1') {
    throw new Error('Explicit server host must be loopback');
  }
  const databaseReady = await db.initDatabase();
  if (!databaseReady) {
    throw new Error('PostgreSQL startup authority is unavailable');
  }
  voiceWebhook.start();
  await cache.init();
  await audit.ensureTable();
  productionEmailOutboxWorker.start();
  productionSupportCaseOutboxWorker.start();
  productionDemoHousekeepingWorker.start();
  productionTaxPreparationWorker.start();
  productionTaxResearchWorker.start();
  app.locals.connectedKnowledgeTransports=require('./knowledge/providerBindings').createProductionKnowledgeTransports(process.env,{getPool:()=>db.getPool()});
  // Explicitly installed transports only; no agent or provider is activated here.
  if(app.locals.connectedKnowledgeTransports instanceof Map&&app.locals.connectedKnowledgeTransports.size){
    app.locals.connectedKnowledgeWorker=new (require('./knowledge/synchronizationWorker').KnowledgeSynchronizationWorker)({pool:db.getPool(),transports:app.locals.connectedKnowledgeTransports,batchSize:3});
    app.locals.connectedKnowledgeWorker.start();
  }
  productionHomepageDemoAdmissionHousekeepingWorker.start();
  productionCapacityAdvisoryContinuationWorker.start();


  const onListening = () => {
    const baseUrl = `http://${listenHost || 'localhost'}:${PORT}`;
    console.log(`
╔══════════════════════════════════════════════╗
║      Northstar Solutions — Platform v1.0     ║
╠══════════════════════════════════════════════╣
║  🌐  ${baseUrl.padEnd(38)}║
║  🔐  Auth:        ${'HttpOnly session cookies'.padEnd(31)}║
║  🗄️  Database:    ${(db.isAvailable() ? '✓ PostgreSQL'.padEnd(31) : '✗ Unavailable'.padEnd(31))}║
║  📞  Retell AI:   ${config.retell.apiKey ? '✓ Ready'.padEnd(31) : '○ Needs API Key'.padEnd(31)}║
║  📱  Twilio SMS:  ${config.twilio.accountSid ? '✓ Ready'.padEnd(31) : '○ Needs API Key'.padEnd(31)}║
╚══════════════════════════════════════════════╝
    `);

    console.log('📍 Pages:');
    console.log(`  ${baseUrl}/               → Landing page`);
    console.log(`  ${baseUrl}/login           → Sign in`);
    console.log(`  ${baseUrl}/signup          → Sign up (14-day free trial)`);
    console.log(`  ${baseUrl}/dashboard       → Contractor dashboard`);
    console.log(`  ${baseUrl}/dashboard/integrations → Integrations`);
    console.log(`  ${baseUrl}/admin           → Admin panel`);
    console.log('');
    console.log('📍 Auth API:');
    console.log(`  POST ${baseUrl}/api/auth/signup          → Queues durable verification delivery`);
    console.log(`  POST ${baseUrl}/api/auth/login           → Sign in`);
    console.log(`  POST ${baseUrl}/api/auth/refresh         → Refresh token`);
    console.log(`  POST ${baseUrl}/api/auth/logout          → Revoke session`);
    console.log(`  GET  ${baseUrl}/api/auth/me              → Current user`);
    console.log('');
  };
  const server = listenHost
    ? app.listen(PORT, listenHost, onListening)
    : app.listen(PORT, onListening);

  server.once('close', () => {
    productionEmailOutboxWorker.stop();
    productionSupportCaseOutboxWorker.stop();
    productionDemoHousekeepingWorker.stop();
    productionTaxPreparationWorker.stop();
    productionTaxResearchWorker.stop();
    app.locals.connectedCallGenerate?.stop();
    app.locals.connectedKnowledgeWorker?.stop();
    productionHomepageDemoAdmissionHousekeepingWorker.stop();
    productionCapacityAdvisoryContinuationWorker.stop();
    voiceWebhook.shutdown();
  });

  return server;
}

// Only auto-start when run directly (not when required via require() for testing)
if (require.main === module) {
  start().catch(err => {
    console.error('[Server] Failed to start:', err);
  });
}

module.exports = { app, start };
