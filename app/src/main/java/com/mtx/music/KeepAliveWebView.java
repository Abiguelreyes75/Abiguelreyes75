package com.mtx.music;

import android.content.Context;
import android.view.View;
import android.webkit.WebView;

/**
 * WebView que siempre se reporta como visible. Si Android le dice a la página que está oculta
 * (app en segundo plano o pantalla apagada), el reproductor de YouTube se pausa solo.
 */
public class KeepAliveWebView extends WebView {

    public KeepAliveWebView(Context context) {
        super(context);
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        super.onWindowVisibilityChanged(View.VISIBLE);
    }

    @Override
    protected void onVisibilityChanged(View changedView, int visibility) {
        super.onVisibilityChanged(changedView, View.VISIBLE);
    }
}
