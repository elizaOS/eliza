package android.webkit;

import java.io.InputStream;
import java.util.Map;

public class WebResourceResponse {
  private final String mimeType;
  private final int statusCode;
  private final Map<String, String> responseHeaders;
  private final InputStream data;

  public WebResourceResponse(String mimeType, String encoding, int statusCode, String reasonPhrase, Map<String, String> responseHeaders, InputStream data) {
    this.mimeType = mimeType;
    this.statusCode = statusCode;
    this.responseHeaders = responseHeaders;
    this.data = data;
  }

  public String getMimeType() { return mimeType; }
  public int getStatusCode() { return statusCode; }
  public Map<String, String> getResponseHeaders() { return responseHeaders; }
  public InputStream getData() { return data; }
}
