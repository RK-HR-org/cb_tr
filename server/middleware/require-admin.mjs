const unauthorizedResponse = {
  error: {
    code: 'AUTH_REQUIRED',
    message: 'Authentication required',
  },
}

function setNoStore(response) {
  response.setHeader('Cache-Control', 'no-store')
}

export function requireAdmin(request, response, next) {
  setNoStore(response)

  if (!request.auth) {
    response.status(401).json(unauthorizedResponse)
    return
  }

  if (request.auth.role !== 'admin') {
    response.status(403).json({
      error: {
        code: 'FORBIDDEN',
        message: 'Administrator access required',
      },
    })
    return
  }

  next()
}
