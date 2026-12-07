package com.mtx.music;

import org.schabi.newpipe.extractor.downloader.Downloader;
import org.schabi.newpipe.extractor.downloader.Request;
import org.schabi.newpipe.extractor.downloader.Response;
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;


/** Las peticiones HTTP que necesita NewPipe Extractor para leer YouTube. */
class NewPipeDownloader extends Downloader {

    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0";
    private static NewPipeDownloader instance;

    static synchronized NewPipeDownloader get() {
        if (instance == null) instance = new NewPipeDownloader();
        return instance;
    }

    @Override
    public Response execute(Request request) throws IOException, ReCaptchaException {
        HttpURLConnection c = (HttpURLConnection) new URL(request.url()).openConnection();
        try {
            c.setConnectTimeout(15000);
            c.setReadTimeout(20000);
            c.setRequestMethod(request.httpMethod());
            c.setRequestProperty("User-Agent", UA);
            Map<String, List<String>> headers = request.headers();
            if (headers != null) {
                for (Map.Entry<String, List<String>> e : headers.entrySet()) {
                    if (e.getValue() == null) continue;
                    c.setRequestProperty(e.getKey(), null);
                    for (String v : e.getValue()) c.addRequestProperty(e.getKey(), v);
                }
            }
            byte[] body = request.dataToSend();
            if (body != null) {
                c.setDoOutput(true);
                try (OutputStream out = c.getOutputStream()) { out.write(body); }
            }
            int code = c.getResponseCode();
            if (code == 429) throw new ReCaptchaException("YouTube pidió verificación", request.url());
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String text = "";
            if (in != null) {
                try (InputStream is = in) {
                    ByteArrayOutputStream buf = new ByteArrayOutputStream();
                    byte[] b = new byte[16384];
                    int n;
                    while ((n = is.read(b)) > 0) buf.write(b, 0, n);
                    text = new String(buf.toByteArray(), StandardCharsets.UTF_8);
                }
            }
            Map<String, List<String>> respHeaders = new HashMap<>();
            for (Map.Entry<String, List<String>> e : c.getHeaderFields().entrySet()) {
                if (e.getKey() != null) respHeaders.put(e.getKey(), e.getValue());
            }
            return new Response(code, c.getResponseMessage(), respHeaders, text, c.getURL().toString());
        } finally {
            c.disconnect();
        }
    }
}
