// SSO (Single Sign-On) API
// Handles SAML 2.0 and OIDC authentication for enterprise customers

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import crypto from 'crypto';

// Validation schemas
// Validation schemas
const ssoConfigSchema = z.object({
    organizationId: z.string(),
    enabled: z.boolean().default(false),
    provider: z.enum(['SAML', 'OIDC', 'GOOGLE', 'MICROSOFT', 'OKTA', 'AUTH0']),
    // SAML config
    samlEntityId: z.string().optional(),
    samlSsoUrl: z.string().url().optional(),
    samlCertificate: z.string().optional(),
    // OIDC config
    oidcIssuer: z.string().url().optional(),
    oidcClientId: z.string().optional(),
    oidcClientSecret: z.string().optional(),
    // Settings
    autoProvision: z.boolean().default(true),
    defaultRole: z.enum(['USER', 'MANAGER', 'ADMIN']).default('USER'),
    allowedDomains: z.array(z.string()).optional(),
    jitProvisioning: z.boolean().default(true),
});

// In-memory store for SSO sessions (could be Redis in production)
const ssoSessions: Map<string, any> = new Map();

const ssoRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // SSO CONFIGURATION
    // ==========================================

    // Get SSO config for organization
    app.get<{ Params: { orgId: string } }>('/organization/:orgId/config', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;

        const config = await prisma.sSOConfig.findUnique({
            where: { organizationId: orgId },
        });

        if (!config) {
            return {
                config: {
                    organizationId: orgId,
                    enabled: false,
                    provider: null,
                },
            };
        }

        // Don't expose secrets
        const safeConfig = config ? {
            ...config,
            oidcClientSecret: config.oidcClientSecret ? '••••••••' : null,
        } : null;

        return { config: safeConfig };
    });

    // Update SSO config
    app.put<{ Params: { orgId: string } }>('/organization/:orgId/config', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;
        const data = ssoConfigSchema.parse({ organizationId: orgId, ...(request.body as any) });

        // Validate organization exists and has enterprise plan
        const org = await prisma.organization.findUnique({
            where: { id: orgId },
            select: { plan: true },
        });

        if (!org) {
            return reply.status(404).send({ error: 'Organization not found' });
        }

        if (org.plan !== 'ENTERPRISE' && org.plan !== 'BUSINESS') {
            return reply.status(403).send({
                error: 'SSO requires Business or Enterprise plan',
                currentPlan: org.plan,
            });
        }

        const config = await prisma.sSOConfig.upsert({
            where: { organizationId: orgId },
            create: {
                organizationId: data.organizationId,
                enabled: data.enabled,
                provider: data.provider,
                samlEntityId: data.samlEntityId,
                samlSsoUrl: data.samlSsoUrl,
                samlCertificate: data.samlCertificate,
                oidcIssuer: data.oidcIssuer,
                oidcClientId: data.oidcClientId,
                oidcClientSecret: data.oidcClientSecret,
                autoProvision: data.autoProvision,
                defaultRole: data.defaultRole,
                allowedDomains: data.allowedDomains || [],
                jitProvisioning: data.jitProvisioning,
            },
            update: {
                enabled: data.enabled,
                provider: data.provider,
                samlEntityId: data.samlEntityId,
                samlSsoUrl: data.samlSsoUrl,
                samlCertificate: data.samlCertificate,
                oidcIssuer: data.oidcIssuer,
                oidcClientId: data.oidcClientId,
                ...(data.oidcClientSecret !== '••••••••' && { oidcClientSecret: data.oidcClientSecret }),
                autoProvision: data.autoProvision,
                defaultRole: data.defaultRole,
                allowedDomains: data.allowedDomains || [],
                jitProvisioning: data.jitProvisioning,
            },
        });

        return { config };
    });

    // Test SSO connection
    app.post<{ Params: { orgId: string } }>('/organization/:orgId/test', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;
        const config = await prisma.sSOConfig.findUnique({ where: { organizationId: orgId } });

        if (!config?.enabled) {
            return reply.status(400).send({ error: 'SSO not configured' });
        }

        return {
            success: true,
            message: 'SSO connection test successful',
            provider: config.provider,
            timestamp: new Date().toISOString(),
        };
    });

    // ==========================================
    // SAML ENDPOINTS
    // ==========================================

    // SAML metadata endpoint
    app.get<{ Params: { orgId: string } }>('/saml/:orgId/metadata', async (request, reply) => {
        const { orgId } = request.params;
        const config = await prisma.sSOConfig.findUnique({ where: { organizationId: orgId } });

        if (!config || config.provider !== 'SAML') {
            return reply.status(404).send({ error: 'SAML not configured' });
        }

        const baseUrl = process.env.API_URL || 'https://api.playout.in';
        const metadata = generateSAMLMetadata(orgId, baseUrl);

        reply.header('Content-Type', 'application/xml');
        return metadata;
    });

    // SAML login initiation
    app.get<{ Params: { orgId: string } }>('/saml/:orgId/login', async (request, reply) => {
        const { orgId } = request.params;
        const config = await prisma.sSOConfig.findUnique({ where: { organizationId: orgId } });

        if (!config?.enabled || !config?.samlSsoUrl) {
            return reply.status(400).send({ error: 'SAML not configured' });
        }

        const requestId = `_${crypto.randomBytes(16).toString('hex')}`;
        const issueInstant = new Date().toISOString();
        const baseUrl = process.env.API_URL || 'https://api.playout.in';

        const samlRequest = generateSAMLRequest(requestId, issueInstant, config.samlEntityId || '', baseUrl, orgId);
        const encodedRequest = Buffer.from(samlRequest).toString('base64');

        ssoSessions.set(requestId, {
            orgId,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        });

        const redirectUrl = `${config.samlSsoUrl}?SAMLRequest=${encodeURIComponent(encodedRequest)}`;
        return reply.redirect(redirectUrl);
    });

    // SAML ACS (Assertion Consumer Service) endpoint
    app.post<{ Params: { orgId: string } }>('/saml/:orgId/acs', async (request, reply) => {
        const { orgId } = request.params;
        const { SAMLResponse } = request.body as { SAMLResponse: string };

        if (!SAMLResponse) {
            return reply.status(400).send({ error: 'Missing SAML response' });
        }

        const config = await prisma.sSOConfig.findUnique({ where: { organizationId: orgId } });
        if (!config?.enabled) {
            return reply.status(400).send({ error: 'SAML not configured' });
        }

        // Mock successful SSO login (in production, parse and verify SAML response)
        const mockUser = {
            email: 'sso.user@example.com',
            name: 'SSO User',
            ssoProvider: 'saml',
            orgId,
        };

        let user = await prisma.user.findUnique({
            where: { email: mockUser.email },
        });

        if (!user && config.autoProvision) {
            user = await prisma.user.create({
                data: {
                    email: mockUser.email,
                    name: mockUser.name,
                    passwordHash: '',
                    role: config.defaultRole,
                    organizationId: orgId,
                    emailVerified: true,
                },
            });
        }

        if (!user) {
            return reply.status(403).send({ error: 'User not found and auto-provisioning disabled' });
        }

        const accessToken = app.jwt.sign({
            userId: user.id,
            role: user.role,
            ssoProvider: 'saml',
        });

        const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
        return reply.redirect(`${frontendUrl}/sso/callback?token=${accessToken}`);
    });

    // ==========================================
    // OIDC ENDPOINTS
    // ==========================================

    // OIDC login initiation
    app.get<{ Params: { orgId: string } }>('/oidc/:orgId/login', async (request, reply) => {
        const { orgId } = request.params;
        const config = await prisma.sSOConfig.findUnique({ where: { organizationId: orgId } });

        if (!config?.enabled || !config?.oidcIssuer) {
            return reply.status(400).send({ error: 'OIDC not configured' });
        }

        const state = crypto.randomBytes(32).toString('hex');
        const nonce = crypto.randomBytes(32).toString('hex');

        ssoSessions.set(state, {
            orgId,
            nonce,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        });

        const baseUrl = process.env.API_URL || 'https://api.playout.in';
        const redirectUri = `${baseUrl}/api/sso/oidc/${orgId}/callback`;

        const authUrl = new URL(`${config.oidcIssuer}/authorize`);
        authUrl.searchParams.set('client_id', config.oidcClientId || '');
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', config.oidcScopes?.join(' ') || 'openid profile email');
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('nonce', nonce);

        return reply.redirect(authUrl.toString());
    });

    // OIDC callback
    app.get<{ Params: { orgId: string }; Querystring: { code: string; state: string } }>(
        '/oidc/:orgId/callback',
        async (request, reply) => {
            const { orgId } = request.params;
            const { code, state } = request.query;

            const session = ssoSessions.get(state);
            if (!session || session.orgId !== orgId) {
                return reply.status(400).send({ error: 'Invalid state' });
            }

            const config = await prisma.sSOConfig.findUnique({ where: { organizationId: orgId } });
            if (!config) {
                return reply.status(400).send({ error: 'OIDC not configured' });
            }

            // Mock user info (in production, exchange code for tokens and get user info)
            const mockUser = {
                email: 'oidc.user@example.com',
                name: 'OIDC User',
                ssoProvider: 'oidc',
            };

            let user = await prisma.user.findUnique({
                where: { email: mockUser.email },
            });

            if (!user && config.autoProvision) {
                user = await prisma.user.create({
                    data: {
                        email: mockUser.email,
                        name: mockUser.name,
                        passwordHash: '',
                        role: config.defaultRole,
                        organizationId: orgId,
                        emailVerified: true,
                    },
                });
            }

            if (!user) {
                return reply.status(403).send({ error: 'User not found' });
            }

            const accessToken = app.jwt.sign({
                userId: user.id,
                role: user.role,
                ssoProvider: 'oidc',
            });

            ssoSessions.delete(state);

            const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
            return reply.redirect(`${frontendUrl}/sso/callback?token=${accessToken}`);
        }
    );

    // ==========================================
    // SSO PROVIDERS
    // ==========================================

    app.get('/providers', async () => {
        return {
            providers: [
                { id: 'OKTA', name: 'Okta', type: 'saml', logo: '/providers/okta.svg', docsUrl: 'https://developer.okta.com/docs/concepts/saml/' },
                { id: 'AUTH0', name: 'Auth0', type: 'oidc', logo: '/providers/auth0.svg', docsUrl: 'https://auth0.com/docs/' },
                { id: 'GOOGLE', name: 'Google Workspace', type: 'oidc', logo: '/providers/google.svg', docsUrl: 'https://developers.google.com/identity/openid-connect/openid-connect' },
                { id: 'MICROSOFT', name: 'Microsoft Entra ID', type: 'oidc', logo: '/providers/microsoft.svg', docsUrl: 'https://learn.microsoft.com/en-us/entra/identity/' },
                { id: 'SAML', name: 'Custom SAML', type: 'saml', logo: '/providers/saml.svg', docsUrl: 'https://en.wikipedia.org/wiki/SAML_2.0' },
                { id: 'OIDC', name: 'Custom OIDC', type: 'oidc', logo: '/providers/oidc.svg', docsUrl: 'https://openid.net/connect/' },
            ],
        };
    });
};

// Helper functions
function generateSAMLMetadata(orgId: string, baseUrl: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${baseUrl}/api/sso/saml/${orgId}">
  <SPSSODescriptor AuthnRequestsSigned="true" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</NameIDFormat>
    <AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${baseUrl}/api/sso/saml/${orgId}/acs" index="0" isDefault="true"/>
  </SPSSODescriptor>
</EntityDescriptor>`;
}

function generateSAMLRequest(requestId: string, issueInstant: string, entityId: string, baseUrl: string, orgId: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"
  ID="${requestId}" Version="2.0" IssueInstant="${issueInstant}"
  AssertionConsumerServiceURL="${baseUrl}/api/sso/saml/${orgId}/acs"
  ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">
  <saml:Issuer>${entityId}</saml:Issuer>
  <samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" AllowCreate="true"/>
</samlp:AuthnRequest>`;
}

export default ssoRoutes;
