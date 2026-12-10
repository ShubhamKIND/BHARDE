package com.bharde.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "UpiChooser")
public class UpiChooserPlugin extends Plugin {

    private static final String TAG = "UpiChooser";

    @PluginMethod
    public void openChooser(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("Must provide a UPI URL", "INVALID_URI");
            return;
        }

        String trimmedUrl = url.trim();
        if (trimmedUrl.length() <= "upi://pay?".length() || !trimmedUrl.startsWith("upi://pay?")) {
            call.reject("Invalid UPI intent URI: must start with upi://pay?", "INVALID_URI");
            return;
        }

        if (trimmedUrl.matches(".*\\s+.*")) {
            call.reject("Invalid UPI intent URI: whitespace not allowed", "INVALID_URI");
            return;
        }

        Uri parsedUri;
        try {
            parsedUri = Uri.parse(trimmedUrl);
        } catch (Exception ex) {
            call.reject("Invalid UPI intent URI: could not parse URI", "INVALID_URI");
            return;
        }

        String scheme = parsedUri.getScheme();
        String host = parsedUri.getHost();
        if (!"upi".equalsIgnoreCase(scheme) || !"pay".equalsIgnoreCase(host)) {
            call.reject("Invalid UPI intent URI: scheme must be upi and host must be pay", "INVALID_URI");
            return;
        }

        String payeeAddress = parsedUri.getQueryParameter("pa");
        if (payeeAddress == null || payeeAddress.trim().isEmpty()) {
            call.reject("Invalid UPI intent URI: missing payee address (pa)", "INVALID_URI");
            return;
        }

        String title = call.getString("title", "Pay via UPI");

        try {
            Intent viewIntent = new Intent(Intent.ACTION_VIEW, parsedUri);
            Intent chooserIntent = Intent.createChooser(viewIntent, title);
            getActivity().startActivity(chooserIntent);

            JSObject ret = new JSObject();
            ret.put("completed", true);
            call.resolve(ret);
        } catch (ActivityNotFoundException ex) {
            Logger.error(TAG, "No app available to handle UPI intent chooser", null);
            call.reject("No compatible UPI app was found on this device.", "NO_UPI_APP");
        } catch (Exception ex) {
            Logger.error(TAG, "Failed to launch UPI intent chooser: " + ex.getClass().getSimpleName(), null);
            call.reject("Could not open UPI app chooser: " + ex.getMessage(), "LAUNCH_FAILED");
        }
    }
}
