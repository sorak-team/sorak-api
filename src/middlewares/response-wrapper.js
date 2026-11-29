// Attach res.success() and res.paginated() helpers so controllers stay terse.
export function responseWrapper(req, res, next) {
  res.success = (data, metaOrMessage, statusCode = 200) => {
    const payload = { success: true, data };
    if (typeof metaOrMessage === 'string') {
      payload.message = metaOrMessage;
    } else if (metaOrMessage) {
      payload.meta = metaOrMessage;
    }
    res.status(statusCode).json(payload);
  };

  res.paginated = (result) => {
    res.json({ success: true, data: result.data, meta: result.meta });
  };

  next();
}
