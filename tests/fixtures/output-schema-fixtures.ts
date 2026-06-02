/**
 * Output schema test fixtures.
 * Mock data matching each tool's executeInternal() return structure,
 * used to validate the shared output schemas.
 */

export const GetWorkspacesFixtures = {
  minimal: {
    items: [],
    total: 0,
    offset: 0,
    limit: 100,
    hasMore: false,
    nextOffset: null
  },
  withWorkspaces: {
    items: [
      {
        id: 1,
        name: 'Personal',
        org: 'personal',
        orgDomain: 'docs',
        docCount: 5,
        docs: [{ docId: 'fdCVLvgAPAD1HXhQcGHCyz', name: 'Customer CRM' }],
        access: 'owners'
      },
      {
        id: 2,
        name: 'Team Workspace',
        org: 'team-org',
        orgDomain: 'team',
        docCount: 10,
        access: 'editors',
        createdAt: '2024-01-15T10:30:00Z',
        updatedAt: '2024-06-20T14:45:00Z'
      }
    ],
    total: 2,
    offset: 0,
    limit: 100,
    hasMore: false,
    nextOffset: null
  }
}

export const CreateDocumentFixtures = {
  basic: {
    success: true as const,
    docId: 'newDocId12345678901234',
    documentName: 'New Project',
    workspaceId: 1,
    url: 'https://docs.getgrist.com/newDocId12345678901234',
    forkedFrom: null,
    message: 'Document created successfully',
    nextSteps: ['Inspect the new document with grist_get_schema']
  },
  forked: {
    success: true as const,
    docId: 'forkedDocId12345678901',
    documentName: 'Project Copy',
    workspaceId: 2,
    url: 'https://docs.getgrist.com/forkedDocId12345678901',
    forkedFrom: 'originalDocId123456789'
  }
}
